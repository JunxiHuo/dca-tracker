import { memo, useRef, useState, type ChangeEvent, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Ban,
  Check,
  CheckCircle2,
  Database as DatabaseIcon,
  FileCheck2,
  FileSpreadsheet,
  LoaderCircle,
  RefreshCw,
  Upload,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { StatusBadge, type StatusTone } from '@/components/StatusBadge';
import { cn } from '@/lib/utils';
import { supabase } from '@/lib/supabase';
import { refreshLedgerShareCache } from '@/lib/etfHoldings';
import { LOCAL_MODE } from '@/lib/localMode';
import { useAccounts, useCashflows } from '@/hooks/usePortfolio';
import { normalizeSymbol } from '@/lib/symbols';
import { classifySchwabSymbol } from '@/lib/schwabTransactions';
import etfHoldings from '@/data/etf-holdings.json';
import { matchSchwabRows, schwabItemRow, schwabLedgerRows } from '@/lib/schwabSync';
import { ledgerEventChip } from '@/lib/ledgerEvents';
import {
  accountLedgerEntries,
  countLedgerEventKinds,
  detectPortfolioImportAdapter,
  isImportableSource,
  isRowFixable,
  newLedgerItemsForAppend,
  rebuildPreviewAfterRowFix,
  retainedRowReasons,
  rowFieldEdits,
  summarizeImportReceipt,
  type AuditOptions,
  type ImportInput,
  type ImportMode,
  type ImportPreview,
  type ImportPreviewRow,
  type ImportReconciliation,
  type ImportRowField,
  type ImportSource,
  type PortfolioImportAdapter,
} from '@/lib/import/index.ts';
import type {
  Database,
  PortfolioLedgerImportResult,
} from '@/lib/database.types';

type FixDraft = Partial<Record<ImportRowField, string>>;
type TxnRow = Database['public']['Tables']['transactions']['Row'];

interface Props {
  transactions: TxnRow[];
}

interface FileInfo {
  name: string;
  size: number;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const KNOWN_ETF_SYMBOLS = new Set([
  ...Object.keys(etfHoldings.etfs),
  ...(etfHoldings._meta.cashLike ?? []),
].map((symbol) => normalizeSymbol(symbol)));

const SOURCE_LABELS: Record<ImportSource, string> = {
  schwab: 'Schwab',
  ibkr: 'IBKR',
  tradingview: 'TradingView',
};

const STATUS_META: Record<ImportPreviewRow['status'], { label: string; tone: StatusTone; icon: typeof Check }> = {
  import: { label: '导入', tone: 'ok', icon: CheckCircle2 },
  duplicate: { label: '重复', tone: 'info', icon: RefreshCw },
  ignore: { label: '忽略', tone: 'neutral', icon: Ban },
  block: { label: '阻止', tone: 'bad', icon: AlertTriangle },
};

function importErrorField(error: unknown, key: 'message' | 'details' | 'hint' | 'code'): string {
  if (!error || typeof error !== 'object' || !(key in error)) return '';
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * An IBKR statement carries its ending cash. Keep it on the broker account so
 * the health page can reconcile ledger cash against the broker to the cent.
 * Best effort: before migration 0058 there is no accounts table.
 */
async function recordStatementCash(source: string, context: Record<string, string> | undefined) {
  const cash = context?.statement_ending_cash;
  const asOf = context?.statement_as_of;
  if (!cash || !asOf || (source !== 'ibkr' && source !== 'schwab')) return;
  const { error } = await supabase
    .from('accounts')
    .update({ statement_cash_usd: Number(cash), statement_as_of: asOf })
    .eq('broker', source);
  if (error && import.meta.env.DEV) console.warn('[import] statement cash not recorded:', error.message);
}

function importErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : importErrorField(error, 'message');
  const details = importErrorField(error, 'details');
  const hint = importErrorField(error, 'hint');
  const code = importErrorField(error, 'code');
  const context = [details, hint, code ? `错误码 ${code}` : ''].filter(Boolean).join(' ');
  return [message || '导入失败，原有数据未改变。', context].filter(Boolean).join(' ');
}

type ImportStep = 'upload' | 'mode' | 'assets' | 'review' | 'commit';

const STEP_LABELS: Record<ImportStep, string> = {
  upload: '上传',
  mode: '方式',
  assets: '证券',
  review: '逐行核对',
  commit: '导入',
};

export function PortfolioImportTools({ transactions }: Props) {
  const qc = useQueryClient();
  const { data: cashflows = [], isLoading: cashflowsLoading, isError: cashflowsError } = useCashflows();
  const accounts = useAccounts();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<ImportMode>('append');
  const [previewHasLedger, setPreviewHasLedger] = useState(false);
  const [fileInfo, setFileInfo] = useState<FileInfo | null>(null);
  const [fileData, setFileData] = useState<{ input: ImportInput; adapter: PortfolioImportAdapter } | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const activeAdapter = fileData?.adapter ?? null;
  const source = activeAdapter?.source;
  const fileRun = useRef(0);
  const [parsing, setParsing] = useState(false);
  const [confirmScope, setConfirmScope] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<PortfolioLedgerImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [step, setStep] = useState<ImportStep>('upload');
  const [fixingRow, setFixingRow] = useState<number | null>(null);
  // Keep a draft across wizard steps without re-rendering the file on every key.
  const fixDraft = useRef<FixDraft>({});
  // Rows of the file the automatic Schwab sync already booked under another key.
  const syncedKeys = useRef<string[]>([]);

  function auditOptions(nextMode: ImportMode, nextSource: ImportSource): AuditOptions {
    // The statement anchor needs the account's full current ledger; while it
    // is unavailable the anchor is skipped and `runImport` refuses the append.
    const ledgerReady = !cashflowsLoading && !cashflowsError && !accounts.isLoading && !accounts.isError;
    setPreviewHasLedger(ledgerReady);
    const accountIds = new Set((accounts.data ?? []).filter((account) => account.broker === nextSource).map((account) => account.id));
    const keys = new Set<string>(syncedKeys.current);
    for (const row of transactions) if (row.import_source === nextSource && row.import_key) keys.add(row.import_key);
    for (const row of cashflows) if (row.import_source === nextSource && row.import_key) keys.add(row.import_key);
    return {
      mode: nextMode,
      existing_import_keys: keys,
      account_ledger: ledgerReady ? accountLedgerEntries(transactions, cashflows, nextSource, accountIds) : undefined,
    };
  }

  function findSyncedKeys(adapter: PortfolioImportAdapter, input: ImportInput): string[] {
    if (adapter.source !== 'schwab') return [];
    const { trades, cash_events } = adapter.normalize(adapter.parse(input));
    const rows = [...trades, ...cash_events].map(schwabItemRow);
    const { present } = matchSchwabRows(rows, schwabLedgerRows(
      transactions.filter((row) => row.import_source === 'schwab'),
      cashflows.filter((row) => row.import_source === 'schwab'),
    ));
    return [...present].map((index) => rows[index].key!);
  }

  function clearState() {
    syncedKeys.current = [];
    setFileInfo(null);
    fileRun.current += 1;
    setFileData(null);
    setPreview(null);
    setMode('append');
    setConfirmScope(false);
    setResult(null);
    setError(null);
    setNotice(null);
    setParsing(false);
    setStep('upload');
    cancelRowFix();
  }

  function rebuildPreview(nextMode: ImportMode) {
    if (!fileData) return;
    const { input, adapter } = fileData;
    setPreview(adapter.audit(input, auditOptions(nextMode, adapter.source)));
    cancelRowFix();
  }

  function startRowFix(sourceIndex: number) {
    setFixingRow(sourceIndex);
    fixDraft.current = {};
  }

  function cancelRowFix() {
    setFixingRow(null);
    fixDraft.current = {};
  }

  function commitRowFix(sourceIndex: number) {
    if (!preview || !source || !activeAdapter) return;
    const rebuilt = rebuildPreviewAfterRowFix(
      activeAdapter,
      preview,
      sourceIndex,
      fixDraft.current,
      auditOptions(mode, source),
    );
    if (!rebuilt) return;
    setPreview(rebuilt);
    cancelRowFix();
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    clearState();
    setFileInfo({ name: file.name, size: file.size });
    if (file.size > MAX_FILE_BYTES) {
      setError('文件超过 5 MB，未读取。');
      return;
    }

    setParsing(true);
    const run = fileRun.current;
    try {
      const input = { text: await file.text(), fileName: file.name };
      if (run !== fileRun.current) return;
      const adapter = detectPortfolioImportAdapter(input);
      if (!adapter) {
        setError('未识别到支持的组合交易文件格式。');
        return;
      }
      if (!isImportableSource(adapter.source)) {
        setError('这是 TradingView 组合文件：它由手工录入，只作为导出目标，不写入账本。请导入 Schwab / IBKR 券商文件，再用「导出 TradingView」生成可导入 TradingView 的文件。');
        return;
      }
      syncedKeys.current = findSyncedKeys(adapter, input);
      const nextPreview = adapter.audit(input, auditOptions('append', adapter.source));
      setFileData({ input, adapter });
      setPreview(nextPreview);
      setStep('mode');
    } catch (parseError) {
      if (run !== fileRun.current) return;
      setError(parseError instanceof Error ? parseError.message : '文件读取失败。');
    } finally {
      if (run === fileRun.current) setParsing(false);
    }
  }

  async function runImport() {
    if (!preview || !source || !canCommit || importing) return;
    if (LOCAL_MODE) {
      setNotice('本地演示模式只展示预览，不写入数据库。');
      return;
    }
    if (cashflowsLoading || cashflowsError) {
      setError('现有现金事件状态不可用，已阻止写入。');
      return;
    }
    if (mode === 'append' && preview.detection.context?.statement_opening_cash && !previewHasLedger) {
      setError('预览生成时账户数据尚未加载，无法按对账单期初现金校准，已阻止写入。请重新选择文件。');
      return;
    }

    const ledgerToImport = mode === 'append' ? newLedgerItemsForAppend(preview) : preview;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const response = await supabase.rpc('import_portfolio_ledger', {
        p_source: source,
        p_trades: ledgerToImport.trades,
        p_cash_events: ledgerToImport.cash_events,
        p_mode: mode,
      });
      if (response.error) throw response.error;
      const nextResult = response.data as PortfolioLedgerImportResult | null;
      if (!nextResult) throw new Error('数据库未返回导入回执。');
      setResult(nextResult);
      setConfirmScope(false);
      await recordStatementCash(source, preview.detection.context);
      setNotice(mode === 'append'
        ? '新增行已提交，重复行未写入。'
        : '导入已提交，所有源行均在同一事务中处理。');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['transactions'] }),
        qc.invalidateQueries({ queryKey: ['cashflows'] }),
        qc.invalidateQueries({ queryKey: ['portfolio_history'] }),
        qc.invalidateQueries({ queryKey: ['performance_cache_status'] }),
        qc.invalidateQueries({ queryKey: ['performance_daily_pnl'] }),
        qc.invalidateQueries({ queryKey: ['tracked_symbol_coverage'] }),
        qc.invalidateQueries({ queryKey: ['price_coverage'] }),
        qc.invalidateQueries({ queryKey: ['daily_prices'] }),
        qc.invalidateQueries({ queryKey: ['quotes'] }),
        qc.invalidateQueries({ queryKey: ['accounts'] }),
      ]);
      // The share page reads the ledger cache; refresh it for the new rows.
      void refreshLedgerShareCache().catch(() => null);
    } catch (importError) {
      setError(importErrorMessage(importError));
    } finally {
      setImporting(false);
    }
  }

  const hasAssetRows = !!preview && (preview.trades.length > 0 || preview.cash_events.some((event) => !!event.ticker));

  const steps: ImportStep[] = hasAssetRows
    ? ['upload', 'mode', 'assets', 'review', 'commit']
    : ['upload', 'mode', 'review', 'commit'];
  const stepIndex = Math.max(0, steps.indexOf(step));
  const goNext = () => setStep(steps[Math.min(stepIndex + 1, steps.length - 1)]);
  const goBack = () => setStep(steps[Math.max(stepIndex - 1, 0)]);
  const canAdvance = step !== 'upload' || (!!preview && !parsing);

  const blockedRows = preview?.status_counts.block ?? 0;
  const importableRows = preview?.status_counts.import ?? 0;

  const canCommit = !!preview
    && preview.can_commit
    // Append needs at least one new row; replacement modes intentionally
    // rebuild rows that the preview currently labels as duplicates.
    && (mode !== 'append' || preview.status_counts.import > 0)
    && preview.errors.length === 0
    && !parsing
    && !importing
    && (mode === 'append' || confirmScope);

  const sourceLabel = source ? SOURCE_LABELS[source] : '未识别来源';

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        title="打开统一导入预览"
        onClick={() => {
          setOpen(true);
          setNotice(null);
          setError(null);
        }}
      >
        <Upload className="h-4 w-4" />
        导入预览
      </Button>

      {(notice || error) && !open && (
        <p className={cn('max-w-sm text-right text-[11px]', error ? 'text-loss' : 'text-muted-foreground')}>
          {error ?? notice}
        </p>
      )}

      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            setError(null);
            setConfirmScope(false);
          }
        }}
      >
        <DialogContent
          closeLabel="取消"
          className="left-0 top-0 h-[100dvh] max-h-[100dvh] w-screen max-w-none translate-x-0 translate-y-0 grid-rows-[auto_1fr_auto] gap-0 overflow-hidden rounded-none border-0 p-0 sm:rounded-none"
        >
          <DialogHeader className="border-b border-border px-4 py-3 sm:px-6">
            <DialogTitle className="flex items-center gap-2 text-base">
              <DatabaseIcon className="h-4 w-4" />
              统一导入预览
            </DialogTitle>
            <DialogDescription className="text-xs">
              文件只在此设备解析。支持 ETF、个股、非美市场证券、现金事件和多币种行；确认前不会写入数据库，每一行都会显示导入、重复、忽略或阻止状态。
            </DialogDescription>
            {!result && (
              <div className="pt-3">
                <ImportStepper steps={steps} current={step} />
              </div>
            )}
          </DialogHeader>

          {/* Keep one vertical scroll port for the takeover. It must be reachable
              and scrollable from the keyboard (WCAG 2.1.1). */}
          <div
            className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-5 sm:px-6"
            tabIndex={0}
            role="region"
            aria-label={`导入步骤：${STEP_LABELS[step]}`}
          >
            <div className="mx-auto w-full max-w-4xl min-w-0 space-y-5">
          {result ? (
            <ImportReceipt result={result} preview={preview} notice={notice} onReset={() => {
              clearState();
              if (inputRef.current) inputRef.current.value = '';
            }} />
          ) : (
            <>
              {step === 'upload' && (
              <div className="space-y-2">
                <Label htmlFor="portfolio-ledger-file">选择交易文件</Label>
                <input
                  ref={inputRef}
                  id="portfolio-ledger-file"
                  type="file"
                  className="sr-only"
                  accept=".csv,.tsv,text/csv,text/tab-separated-values"
                  aria-describedby="portfolio-ledger-file-help"
                  onChange={(event) => void handleFileChange(event)}
                />
                <label
                  htmlFor="portfolio-ledger-file"
                  className="group flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border border-border bg-surface-elevated px-3 py-2.5 transition-colors hover:border-primary/40 hover:bg-accent/50 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground group-hover:text-foreground">
                    {parsing ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {fileInfo?.name ?? '选择券商或组合交易文件'}
                    </span>
                    <span id="portfolio-ledger-file-help" className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {fileInfo
                        ? `${formatBytes(fileInfo.size)} · ${sourceLabel}`
                        : '支持 CSV/Tab 分隔文件，最大 5 MB'}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-primary">
                    <Upload className="h-4 w-4" />
                    <span className="hidden sm:inline">{fileInfo ? '更换文件' : '选择文件'}</span>
                  </span>
                </label>
                {preview && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusBadge tone={preview.detection.supported ? 'ok' : 'bad'} dot>
                        {sourceLabel}
                      </StatusBadge>
                      <span className="truncate text-xs text-muted-foreground">{preview.format}</span>
                    </div>
                    <span className="text-xs text-muted-foreground">表头第 {preview.detection.header_row ?? '未知'} 行</span>
                  </div>
                )}
              </div>
              )}

              {preview && step === 'mode' && (
                  <div className="space-y-2">
                    <Label>导入方式</Label>
                    <SegmentedControl
                      value={mode}
                      onChange={(nextMode) => {
                        setMode(nextMode);
                        setConfirmScope(false);
                        rebuildPreview(nextMode);
                      }}
                      name="portfolio-ledger-import-mode"
                      ariaLabel="选择导入方式"
                      className="w-full sm:w-auto"
                      options={[
                        { value: 'append', label: '新增导入' },
                        { value: 'replace_source', label: '替换此来源' },
                        { value: 'reset_all', label: '清空全部后导入' },
                      ]}
                    />
                    <p className="text-xs leading-5 text-muted-foreground">
                      {mode === 'append'
                        ? '只增加当前来源的新行，现有记录不变。'
                        : mode === 'replace_source'
                          ? `只删除并重建 ${sourceLabel} 的导入记录，手工记录和其他来源不受影响。`
                          : '删除当前用户全部交易、现金事件和资金批次后重建，必须再次确认。'}
                    </p>
                  </div>
              )}

              {preview && step === 'assets' && hasAssetRows && (
                <AssetReview preview={preview} transactions={transactions} />
              )}

              {preview && step === 'review' && (
                <>
                  <ImportProblemBanner
                    blocked={blockedRows}
                    importable={importableRows}
                    total={preview.rows.length}
                    errors={preview.errors}
                    warnings={preview.warnings}
                  />
                  <StatusCounts preview={preview} />
                  <EventKindSummary rows={preview.rows} />
                  <ReconciliationSummary reconciliation={preview.reconciliation} />
                  <ImportRows
                    rows={preview.rows}
                    adapter={activeAdapter}
                    fixingSourceIndex={fixingRow}
                    fixDraft={fixDraft}
                    onStartFix={startRowFix}
                    onCancelFix={cancelRowFix}
                    onApplyFix={commitRowFix}
                  />
                </>
              )}

              {preview && step === 'commit' && (
                <>
                  <StatusCounts preview={preview} />
                  <ReconciliationSummary reconciliation={preview.reconciliation} />
                  {mode !== 'append' && (
                    <label className={cn(
                      'flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-3 text-sm transition-colors',
                      confirmScope ? 'border-warn/50 bg-warn-soft' : 'border-border bg-surface-elevated hover:border-warn/40',
                    )}>
                      <input
                        type="checkbox"
                        className="mt-1 h-4 w-4 accent-[hsl(var(--warn))]"
                        checked={confirmScope}
                        onChange={(event) => setConfirmScope(event.target.checked)}
                      />
                      <span>
                        {mode === 'replace_source'
                          ? `我确认只替换 ${sourceLabel} 的已有导入记录。`
                          : '我确认清空当前组合的全部交易、现金事件和资金批次后再导入。'}
                      </span>
                    </label>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {LOCAL_MODE ? '本地演示模式不会写入数据库。' : '所有记录一次性写入，失败不会留下部分数据。'}
                  </p>
                </>
              )}

              {error && <p className="text-xs text-loss" role="alert">{error}</p>}
              {notice && <p className="text-xs text-muted-foreground" aria-live="polite">{notice}</p>}
            </>
          )}
            </div>
          </div>

          {!result && (
            <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 sm:px-6">
              <Button
                type="button"
                variant="ghost"
                disabled={stepIndex === 0 || importing}
                onClick={goBack}
              >
                <ChevronLeft className="h-4 w-4" />
                上一步
              </Button>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" onClick={clearState} disabled={importing || !preview}>
                  重新选择
                </Button>
                {step === 'commit' ? (
                  <Button type="button" disabled={!canCommit} onClick={() => void runImport()}>
                    {importing ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <FileCheck2 className="h-4 w-4" />}
                    {importing ? '正在导入' : LOCAL_MODE ? '查看写入边界' : '确认并导入'}
                  </Button>
                ) : (
                  <Button type="button" disabled={!canAdvance} onClick={goNext}>
                    下一步
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Numbered stepper: done steps fill in with a check, the current one rings. */
function ImportStepper({ steps, current }: { steps: ImportStep[]; current: ImportStep }) {
  const currentIndex = Math.max(0, steps.indexOf(current));
  return (
    <ol className="flex min-w-0 items-center gap-1 overflow-x-auto" aria-label="导入步骤">
      {steps.map((id, index) => {
        const done = index < currentIndex;
        const active = index === currentIndex;
        return (
          <li key={id} className="flex min-w-0 items-center gap-1">
            <span
              className="flex shrink-0 items-center gap-1.5"
              aria-current={active ? 'step' : undefined}
            >
              <span
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold',
                  done && 'border-foreground bg-foreground text-background',
                  active && 'border-foreground text-foreground',
                  !done && !active && 'border-border text-muted-foreground',
                )}
              >
                {done ? <Check className="h-3 w-3" /> : index + 1}
              </span>
              <span
                className={cn(
                  'whitespace-nowrap text-[11px]',
                  active ? 'font-medium text-foreground' : 'text-muted-foreground',
                )}
              >
                {STEP_LABELS[id]}
                {done && <span className="sr-only">（已完成）</span>}
              </span>
            </span>
            {index < steps.length - 1 && <span className="h-px w-4 shrink-0 bg-border sm:w-8" aria-hidden />}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Problem banner: how many rows need attention, one explanatory line, and the
 * counts as chips. Blocked rows keep their own reasons in the row list — the
 * banner summarizes, it never rewrites them.
 */
function ImportProblemBanner({
  blocked,
  importable,
  total,
  errors,
  warnings,
}: {
  blocked: number;
  importable: number;
  total: number;
  errors: ReadonlyArray<string>;
  warnings: ReadonlyArray<string>;
}) {
  const tone = blocked > 0 ? 'block' : warnings.length > 0 ? 'warn' : 'ok';
  if (tone === 'ok') {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-gain/30 bg-gain-soft px-3 py-2.5 text-sm" aria-live="polite">
        <FileCheck2 className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <p className="font-medium">{total} 行全部可以导入</p>
          <p className="mt-0.5 text-xs leading-5">确认前不会写入数据库；新增导入只提交新行，重复行不会写入。</p>
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        'flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm',
        tone === 'block' ? 'border-loss/30 bg-loss-soft' : 'border-warn/30 bg-warn-soft',
      )}
      aria-live="polite"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {tone === 'block' ? `${blocked} 行需要处理` : `${warnings.length} 条需要留意`}
        </p>
        <p className="mt-0.5 text-xs leading-5">
          {total} 行中 {importable} 行可以导入。
          {tone === 'block' ? '被阻止的行会标明原因，可在下方逐行核对中就地修正，或修好源文件后重新选择。' : '这些行仍会导入，但语义可能被降级。'}
        </p>
        <ul className="mt-1.5 space-y-1 text-xs leading-5">
          {(tone === 'block' ? errors : warnings).slice(0, 6).map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
        {(tone === 'block' ? errors : warnings).length > 6 && (
          <p className="mt-1 text-xs">还有 {(tone === 'block' ? errors : warnings).length - 6} 条。</p>
        )}
      </div>
      <span className="shrink-0 rounded-md border border-current/30 px-1.5 py-0.5 font-num text-[11px]">
        {tone === 'block' ? `${blocked} 阻止` : `${warnings.length} 提示`}
      </span>
    </div>
  );
}

function StatusCounts({ preview }: { preview: ImportPreview }) {
  const items: Array<{ status: ImportPreviewRow['status']; label: string }> = [
    { status: 'import', label: '待导入' },
    { status: 'duplicate', label: '重复' },
    { status: 'ignore', label: '忽略' },
    { status: 'block', label: '阻止' },
  ];
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
      {items.map(({ status, label }) => {
        const meta = STATUS_META[status];
        const Icon = meta.icon;
        return (
          <div key={status} className="min-w-0 bg-surface px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground"><Icon className="h-3.5 w-3.5" />{label}</div>
            <div className="mt-1 font-num text-lg font-semibold">{preview.status_counts[status]}</div>
          </div>
        );
      })}
    </div>
  );
}

function EventKindSummary({ rows }: { rows: ImportPreviewRow[] }) {
  const counts = countLedgerEventKinds(rows, ['import', 'duplicate']);
  if (counts.length === 0) return null;
  return (
    <section className="space-y-2" aria-labelledby="portfolio-import-event-kinds-title">
      <div className="flex items-center justify-between gap-2">
        <h3 id="portfolio-import-event-kinds-title" className="text-sm font-semibold">事件类型构成</h3>
        <span className="text-xs text-muted-foreground">待导入与重复行</span>
      </div>
      <div className="flex flex-wrap gap-1.5 rounded-lg border border-border bg-surface-elevated px-3 py-2.5">
        {counts.map(({ kind, count }) => {
          const chip = ledgerEventChip(kind);
          return (
            <StatusBadge key={kind} tone={chip.tone} dot>
              {chip.label}
              <span className="font-num tabular-nums">{count}</span>
            </StatusBadge>
          );
        })}
      </div>
    </section>
  );
}

function ReconciliationSummary({ reconciliation }: { reconciliation: ImportReconciliation }) {
  // An append audited against the account's ledger leads with the account
  // after the import; the file's own figures stay visible underneath.
  const account = reconciliation.basis === 'account_after_import' ? reconciliation.account_after_import : undefined;
  const holdings = Object.entries(account ? account.ending_shares : reconciliation.ending_shares);
  return (
    <section className="space-y-2" aria-labelledby="portfolio-import-reconciliation-title">
      <div className="flex items-center justify-between gap-2">
        <h3 id="portfolio-import-reconciliation-title" className="text-sm font-semibold">导入前对账</h3>
        <span className="text-xs text-muted-foreground">
          {account ? '按账户已有记录加本次新增行计算' : `仅按文件内记录计算${reconciliation.first_date ? `（文件从 ${reconciliation.first_date} 开始）` : ''}`}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
        <ReconciliationMetric
          label={account ? '导入后账户期末现金' : '文件内期末现金'}
          value={`${account ? account.ending_cash_usd : reconciliation.ending_cash_usd} USD`}
        />
        <ReconciliationMetric label="外部入金" value={`${reconciliation.investor_inflows_usd} USD`} />
        <ReconciliationMetric label="外部流出" value={`${reconciliation.investor_outflows_usd} USD`} />
        <ReconciliationMetric label={account ? '导入后持有证券' : '证券数量'} value={String(holdings.length)} />
      </div>
      {holdings.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs text-muted-foreground">
          {account && <span>导入后持股</span>}
          {holdings.map(([ticker, shares]) => <span key={ticker}><strong className="font-num text-foreground">{ticker}</strong> {shares} 股</span>)}
        </div>
      )}
      {account && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs text-muted-foreground">
          <span>
            文件内期末现金 <strong className="font-num font-medium text-foreground">{reconciliation.ending_cash_usd} USD</strong>
            {reconciliation.first_date ? `（文件从 ${reconciliation.first_date} 开始，未含之前的记录）` : ''}
          </span>
        </div>
      )}
      {Object.entries(reconciliation.cash_by_kind).length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs text-muted-foreground">
          {Object.entries(reconciliation.cash_by_kind).map(([kind, amount]) => <span key={kind}><strong className="font-medium text-foreground">{kind}</strong> {amount} USD</span>)}
        </div>
      )}
    </section>
  );
}

function ReconciliationMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 bg-surface px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-num text-sm font-semibold" title={value}>{value}</div>
    </div>
  );
}

interface RowFixProps {
  adapter: PortfolioImportAdapter | null;
  fixingSourceIndex: number | null;
  fixDraft: MutableRefObject<FixDraft>;
  onStartFix: (sourceIndex: number) => void;
  onCancelFix: () => void;
  onApplyFix: (sourceIndex: number) => void;
}

function ImportRows({ rows, adapter, fixingSourceIndex, ...fix }: { rows: ImportPreviewRow[] } & RowFixProps) {
  return (
    <section className="min-w-0 space-y-2" aria-labelledby="portfolio-import-rows-title">
      <div className="flex items-center justify-between gap-2">
        <h3 id="portfolio-import-rows-title" className="text-sm font-semibold">逐行结果</h3>
        <span className="text-xs text-muted-foreground">{rows.length} 行</span>
      </div>
      <div
        className="min-w-0 overflow-x-auto rounded-lg border border-border"
        tabIndex={0}
        role="region"
        aria-label="逐行结果，可滚动"
      >
        <div role="table" aria-label="导入逐行结果" className="text-xs">
          <div role="row" className="hidden grid-cols-[3.5rem_8rem_5rem_minmax(12rem,1fr)_minmax(10rem,1fr)] gap-2 border-b border-border bg-surface-elevated px-3 py-2 font-medium text-muted-foreground sm:grid">
            <span role="columnheader">行</span>
            <span role="columnheader">动作</span>
            <span role="columnheader">状态</span>
            <span role="columnheader">识别结果</span>
            <span role="columnheader">说明</span>
          </div>
          {rows.map((row) => (
            <ImportRow
              key={`${row.source_index}-${row.action}-${row.reason ?? ''}`}
              row={row}
              editing={fixingSourceIndex === row.source_index}
              fix={isRowFixable(adapter, row) ? fix : undefined}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

const ImportRow = memo(function ImportRow({ row, editing, fix }: {
  row: ImportPreviewRow;
  editing: boolean;
  fix?: Omit<RowFixProps, 'adapter' | 'fixingSourceIndex'>;
}) {
  const meta = STATUS_META[row.status];
  const summary = itemSummary(row);
  const chip = row.item && ledgerEventChip('side' in row.item ? row.item.side : row.item.event_type);
  return (
    <div className="border-b border-border last:border-b-0 [content-visibility:auto] [contain-intrinsic-block-size:auto_48px]">
      <div role="row" className="grid grid-cols-[3.25rem_minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[3.5rem_8rem_5rem_minmax(12rem,1fr)_minmax(10rem,1fr)] sm:items-center sm:gap-2">
        <span role="cell" className="tnum text-muted-foreground">{row.source_index || '文件'}</span>
        <span role="cell" className="min-w-0 truncate" title={row.action}>{row.action || '未知'}</span>
        <span role="cell"><StatusBadge tone={meta.tone} dot>{meta.label}</StatusBadge></span>
        <span role="cell" className="col-span-2 flex min-w-0 flex-wrap items-center gap-1.5 leading-5 text-muted-foreground sm:col-span-1">
          {chip && <StatusBadge tone={chip.tone} className="shrink-0">{chip.label}</StatusBadge>}
          <span className="min-w-0 break-words tnum sm:truncate" title={summary}>{summary}</span>
        </span>
        <span role="cell" className={cn('col-span-2 min-w-0 break-words leading-5 sm:col-span-1', row.status === 'block' ? 'text-loss' : 'text-muted-foreground')}>
          {row.reason ?? '可写入'}
          {fix && !editing && (
            <>
              {' '}
              <button
                type="button"
                onClick={() => fix.onStartFix(row.source_index)}
                className="font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                修正此行
              </button>
            </>
          )}
        </span>
      </div>
      {editing && fix && (
        <RowFixForm row={row} draft={fix.fixDraft} onCancel={fix.onCancelFix} onApply={() => fix.onApplyFix(row.source_index)} />
      )}
    </div>
  );
});

/**
 * The inline fix form for one blocked row. Every field starts pre-filled
 * with the row's original source text (never blank), so applying without
 * touching anything just re-runs the same validation that blocked it. The
 * original text stays visible under each edited field — a fix is always a
 * visible edit on top of the source row, never a silent replacement of it.
 */
function RowFixForm({ row, draft, onCancel, onApply }: {
  row: ImportPreviewRow;
  draft: MutableRefObject<FixDraft>;
  onCancel: () => void;
  onApply: () => void;
}) {
  const [values, setValues] = useState(() => draft.current);
  const edits = rowFieldEdits(row, values);
  return (
    // The row list is an ARIA table, so the form has to sit in a row/cell pair.
    // Dropped straight into the table it would expose its inputs and buttons as
    // owned children of role="table", which is invalid (axe aria-required-children).
    <div role="row" className="border-t border-dashed border-border bg-surface-elevated">
      <div role="cell" className="block space-y-2.5 px-3 py-3">
      <p className="text-xs text-muted-foreground">
        修正第 {row.source_index} 行：{row.reason}。修改下方字段后应用，原始值始终保留在旁供核对。
      </p>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {edits.map(({ field, label, original, current }) => (
          <div key={field} className="min-w-0 space-y-1">
            <Label htmlFor={`row-fix-${row.source_index}-${field}`} className="text-xs">{label}</Label>
            <input
              id={`row-fix-${row.source_index}-${field}`}
              type="text"
              value={current}
              onChange={(event) => {
                draft.current = { ...values, [field]: event.target.value };
                setValues(draft.current);
              }}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {current !== original && (
              <p className="truncate text-[11px] text-muted-foreground" title={original}>原始值：{original || '（空）'}</p>
            )}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>取消</Button>
        <Button type="button" size="sm" onClick={onApply}>
          <Check className="h-3.5 w-3.5" />应用修正
        </Button>
      </div>
      </div>
    </div>
  );
}

function itemSummary(row: ImportPreviewRow): string {
  const item = row.item;
  if (!item) return row.category === 'error' ? '无法归一化' : '未保留为组合记录';
  if ('side' in item) {
    const nativePrice = item.source_price ?? item.price;
    const nativeCurrency = item.source_currency || 'USD';
    return `${item.ticker} ${item.shares} 股 · 成交 ${nativePrice} ${nativeCurrency}/股 · 结算 ${item.usd_amount} USD`;
  }
  return `${item.ticker ? `${item.ticker} · ` : ''}${item.source_amount} ${item.source_currency} · ${item.usd_amount} USD`;
}

function ImportReceipt({
  result,
  preview,
  notice,
  onReset,
}: {
  result: PortfolioLedgerImportResult;
  preview: ImportPreview | null;
  notice: string | null;
  onReset: () => void;
}) {
  const summary = preview
    ? summarizeImportReceipt({
      result,
      status_counts: preview.status_counts,
      total_rows: preview.rows.length,
      prefiltered_duplicates: preview.mode === 'append' ? preview.status_counts.duplicate : 0,
    })
    : null;
  const retainedReasons = preview ? retainedRowReasons(preview.rows) : [];
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-base font-semibold"><CheckCircle2 className="h-5 w-5 text-gain" />导入回执</div>
      {notice && <p className="text-sm text-muted-foreground" aria-live="polite">{notice}</p>}

      {summary && (
        <section className="space-y-2" aria-labelledby="portfolio-import-receipt-summary-title">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="portfolio-import-receipt-summary-title" className="text-sm font-semibold">源文件行汇总</h3>
          </div>
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
            <ReceiptMetric label="已导入" value={summary.imported} />
            <ReceiptMetric label="重复" value={summary.duplicates} />
            <ReceiptMetric label="未写入" value={summary.skipped} />
            <ReceiptMetric label="总行数" value={summary.total} />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            源文件 {summary.total} 行中写入 {summary.imported} 行；其余 {summary.skipped} 行包含 {summary.duplicates} 行重复、
            {summary.ignored} 行按来源规则忽略、{summary.blocked} 行被阻止。
          </p>
        </section>
      )}

      <section className="space-y-2" aria-labelledby="portfolio-import-receipt-records-title">
        <h3 id="portfolio-import-receipt-records-title" className="text-sm font-semibold">写入的账本记录</h3>
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
          <ReceiptMetric label="新增交易" value={result.transactions_added} />
          <ReceiptMetric label="新增现金事件" value={result.cashflows_added} />
          <ReceiptMetric label="重复保留" value={result.unchanged} />
          <ReceiptMetric label="移除记录" value={result.removed} />
        </div>
      </section>

      {retainedReasons.length > 0 && (
        <section className="space-y-2" aria-labelledby="portfolio-import-receipt-reasons-title">
          <h3 id="portfolio-import-receipt-reasons-title" className="text-sm font-semibold">未写入行的原因</h3>
          <p className="text-xs text-muted-foreground">以下行未写入，原因如下。</p>
          <ul
            className="max-h-40 space-y-1 overflow-auto rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs leading-5"
            tabIndex={0}
          >
            {retainedReasons.slice(0, 20).map((entry) => (
              <li key={`${entry.source_index}-${entry.status}-${entry.reason}`} className="flex flex-wrap items-baseline gap-x-2">
                <span className="tnum text-muted-foreground">第 {entry.source_index} 行</span>
                <StatusBadge tone={STATUS_META[entry.status].tone} dot>{STATUS_META[entry.status].label}</StatusBadge>
                <span className={cn('min-w-0 break-words', entry.status === 'block' ? 'text-loss' : 'text-muted-foreground')}>
                  {entry.reason}
                </span>
              </li>
            ))}
          </ul>
          {retainedReasons.length > 20 && (
            <p className="text-xs text-muted-foreground">还有 {retainedReasons.length - 20} 行保留了原因文本。</p>
          )}
        </section>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" onClick={onReset}><RefreshCw className="h-4 w-4" />读取另一文件</Button>
      </div>
    </div>
  );
}

// Classification is local and descriptive. Only the asset step needs it.
function AssetReview({ preview, transactions }: Props & { preview: ImportPreview }) {
  const descriptions = new Map<string, string>();
  for (const row of transactions) {
    if (row.source_description) descriptions.set(normalizeSymbol(row.ticker), row.source_description);
  }
  const tickers = new Set<string>();
  for (const trade of preview.trades) {
    const ticker = normalizeSymbol(trade.ticker);
    tickers.add(ticker);
    if (trade.source_description) descriptions.set(ticker, trade.source_description);
  }
  for (const event of preview.cash_events) if (event.ticker) tickers.add(normalizeSymbol(event.ticker));
  const symbols = [...tickers].filter(Boolean).sort();
  return (
    <section className="space-y-2" aria-labelledby="portfolio-import-assets-title">
      <div className="flex items-center justify-between gap-2">
        <h3 id="portfolio-import-assets-title" className="text-sm font-semibold">证券识别</h3>
        <span className="text-xs text-muted-foreground">{symbols.length} 个证券</span>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">识别结果只用于提示；ETF、个股、非美市场证券和未分类代码都会继续写入组合账本。</p>
      <div className="divide-y divide-border rounded-lg border border-border">
        {symbols.map((ticker) => {
          const classification = classifySchwabSymbol({
            ticker, description: descriptions.get(ticker), knownEtfSymbols: KNOWN_ETF_SYMBOLS,
          });
          return (
            <div key={ticker} className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:flex-nowrap">
              <span className="min-w-16 font-num text-sm font-semibold">{ticker}</span>
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                {classification === 'unknown' ? '未分类；仍会写入组合账本。' : classification === 'etf' ? '识别为 ETF；会写入组合账本。' : '识别为个股；会写入组合账本。'}
              </span>
              <StatusBadge tone={classification === 'etf' ? 'info' : classification === 'stock' ? 'neutral' : 'warn'} dot>
                {classification === 'etf' ? 'ETF' : classification === 'stock' ? '个股' : '未分类'} · 导入
              </StatusBadge>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ReceiptMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0 bg-surface px-3 py-2.5">
      <div className="truncate text-xs text-muted-foreground" title={label}>{label}</div>
      <div className="mt-1 font-num text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
