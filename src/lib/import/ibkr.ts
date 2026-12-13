import {
  STATEMENT_AS_OF_CONTEXT_KEY,
  STATEMENT_CASH_CONTEXT_KEY,
  STATEMENT_OPENING_CASH_CONTEXT_KEY,
  STATEMENT_OPENING_ROW_CONTEXT_KEY,
  STATEMENT_PERIOD_START_CONTEXT_KEY,
  addDuplicateOrdinals,
  buildImportPreview,
  decimalAdd,
  decimalDivide,
  decimalMultiply,
  decimalSubtract,
  fixedDecimal,
  isUsCurrency,
  makeImportKey,
  normalizeAction,
  normalizeHeader,
  normalizeTicker,
  parseDate,
  parseDelimited,
  rowsForItems,
  signedTradeAmount,
} from './common.ts';
import { withStatementAnchor } from './statementAnchor.ts';
import type {
  ImportDelimiter,
  ImportDetection,
  ImportInput,
  ImportRowField,
  LedgerCashEvent,
  LedgerCashEventType,
  LedgerTrade,
  NormalizedLedger,
  ParsedImport,
  ParsedImportRow,
  PortfolioImportAdapter,
} from './types.ts';

type IbkrColumn =
  | 'date'
  | 'action'
  | 'symbol'
  | 'quantity'
  | 'price'
  | 'fees'
  | 'gross_amount'
  | 'net_amount'
  | 'amount'
  | 'currency'
  | 'description'
  | 'usd_amount'
  | 'fx_rate'
  | 'exchange'
  | 'account';

interface IbkrParsedImport extends ParsedImport {
  columns: Partial<Record<IbkrColumn, number>>;
}

interface IbkrRowContext {
  amountIsGrossProceeds: boolean;
  amountIsBaseCurrency: boolean;
  defaultCurrency: string;
}

const IBKR_DELIMITERS: ImportDelimiter[] = [',', '\t', ';'];

const COLUMN_ALIASES: Record<IbkrColumn, string[]> = {
  date: [
    'date/time', 'date time', 'datetime', 'date', 'trade date', 'tradedate',
    'transaction date', 'transactiondate', 'settlement date', 'settlementdate',
    '日期/时间', '日期时间', '日期', '交易日期', '结算日期',
  ],
  action: [
    'type', 'action', 'activity', 'activity type', 'activitytype',
    'transaction type', 'transactiontype', 'buy/sell', 'buy sell', 'instruction',
    '类型', '操作', '活动', '交易类型',
  ],
  symbol: ['symbol', 'ticker', 'code', 'local symbol', 'localsymbol', '符号', '证券代码', '代码'],
  quantity: ['quantity', 'qty', 'shares', '数量', '股数'],
  price: ['t. price', 't.price', 'trade price', 'tradeprice', 'unit price', 'unitprice', 'price', '成交价', '成交价格', '价格'],
  fees: [
    'total comm/tax', 'total comm tax', 'total commission', 'total commission/tax',
    'totalcom/tax', 'totalcomm/tax', 'tax/fee', 'tax fee', 'comm/fee', 'comm fee',
    'fees & comm', 'fees and comm', 'commissions', 'commission', 'ibcommission', 'other fees', 'otherfees',
    'taxes', 'fees', 'fee',
    '总佣金/税费', '总佣金', '税/费', '手续费', '费用', '佣金',
  ],
  gross_amount: [
    'gross amount', 'grossamount', 'gross proceeds', 'grossproceeds', 'proceeds',
    '收益', '成交金额', '毛金额',
  ],
  net_amount: [
    'net amount', 'netamount', 'net cash', 'netcash', 'net proceeds', 'netproceeds',
    'net cash amount', 'netcashamount', '净现金', '净金额', '净收益', '净额',
  ],
  amount: ['trade money', 'trademoney', 'net cash', 'netcash', 'amount', 'total amount', '总额', '金额'],
  currency: ['currency', 'currency primary', 'currencyprimary', 'currency of trade', 'price currency', 'pricecurrency', 'ccy', '币种', '货币', '价格货币'],
  description: ['description', 'security description', 'securitydescription', 'details', 'memo', '说明', '描述'],
  usd_amount: [
    'usd', 'usd amount', 'usd settlement', 'usd net amount', 'usd net cash', 'usd amount settled',
    '美元金额', '美元结算金额',
  ],
  fx_rate: ['exchange rate', 'exchange rate to usd', 'fx rate', 'fxrate', 'fx rate to usd', '汇率', '美元汇率'],
  exchange: ['exchange', 'market', 'listing exchange', 'listingexchange', '交易所', '市场'],
  account: ['account', 'account id', 'accountid', '账户', '账号'],
};

const ACTION_ALIASES: Record<string, 'buy' | 'sell' | LedgerCashEventType | null> = {
  buy: 'buy',
  bought: 'buy',
  purchase: 'buy',
  'buy to open': 'buy',
  'buy to cover': 'buy',
  'dividend reinvestment': 'buy',
  'reinvest dividend': 'buy',
  'reinvest shares': 'buy',
  股息再投资: 'buy',
  买: 'buy',
  买入: 'buy',
  sell: 'sell',
  sold: 'sell',
  sale: 'sell',
  'sell to close': 'sell',
  卖: 'sell',
  卖出: 'sell',
  dividend: 'dividend',
  dividends: 'dividend',
  'cash dividend': 'dividend',
  'payment in lieu': 'dividend',
  'payment in lieu of dividend': 'dividend',
  股息: 'dividend',
  股息收入: 'dividend',
  入金: 'broker_deposit',
  存款: 'broker_deposit',
  deposit: 'broker_deposit',
  'cash deposit': 'broker_deposit',
  'wire received': 'broker_deposit',
  提款: 'broker_withdrawal',
  取款: 'broker_withdrawal',
  出金: 'broker_withdrawal',
  withdrawal: 'broker_withdrawal',
  'cash withdrawal': 'broker_withdrawal',
  'wire sent': 'broker_withdrawal',
  利息: 'interest',
  interest: 'interest',
  'bank interest': 'interest',
  'credit interest': 'interest',
  'debit interest': 'interest',
  预扣税: 'tax',
  tax: 'tax',
  'withholding tax': 'tax',
  withholding: 'tax',
  'foreign tax withholding': 'tax',
  税: 'tax',
  费用: 'fee',
  fee: 'fee',
  fees: 'fee',
  commission: 'fee',
  手续费: 'fee',
  'fx transfer': 'fx_conversion',
  'forex trade component': 'fx_conversion',
  forex: 'fx_conversion',
  外汇交易组成部分: 'fx_conversion',
  换汇: 'fx_conversion',
};

const IBKR_ADJUSTMENT_ACTIONS = new Set(['adjustment', 'adjust', 'adj', '调整']);
const FX_TRANSLATION_PNL_PATTERN = /^fx\s+translations?\s+p\s*(?:&|\/)\s*l(?:\s+adjustment)?$/i;

function isFxTranslationPnlAdjustment(action: string, description: string): boolean {
  return IBKR_ADJUSTMENT_ACTIONS.has(normalizeAction(action))
    && FX_TRANSLATION_PNL_PATTERN.test(normalizeAction(description));
}

const EXCHANGE_SUFFIXES: Record<string, string> = {
  ASX: 'AX',
  ASX24: 'AX',
  SEHK: 'HK',
  HKEX: 'HK',
  LSE: 'L',
  LSEETF: 'L',
  TSEJ: 'T',
  TSEJAPAN: 'T',
  TSE: 'TO',
  TSX: 'TO',
  TSXV: 'V',
  SIX: 'SW',
  FWB: 'DE',
  IBIS: 'DE',
  XETRA: 'DE',
  EPA: 'PA',
  EURONEXT: 'PA',
  AMS: 'AS',
  BME: 'MC',
  MIL: 'MI',
  BOVESPA: 'SA',
  BVMF: 'SA',
  NSE: 'NS',
  BSE: 'BO',
  KRX: 'KS',
  TWSE: 'TW',
  SGX: 'SI',
};

const CURRENCY_SUFFIXES: Record<string, string> = {
  AUD: 'AX',
  CAD: 'TO',
  HKD: 'HK',
  GBP: 'L',
  JPY: 'T',
  KRW: 'KS',
  SEK: 'ST',
  SGD: 'SI',
  TWD: 'TW',
};

/**
 * Stockholm listings were imported as bare symbols before the importer added
 * the .ST suffix (SIVE, now SIVE.ST). When the importer adds the suffix
 * itself, the import key keeps the bare symbol, so rows already in a ledger
 * still deduplicate on re-import. A symbol the file already spells with a
 * suffix keeps it in the key.
 */
const STOCKHOLM_SUFFIX = 'ST';

function keyTicker(ticker: string, rawSymbol: string): string {
  const bare = sourceSymbol(rawSymbol);
  return bare && ticker === `${bare}.${STOCKHOLM_SUFFIX}` ? bare : ticker;
}

/** ISIN country prefix in an IBKR description, e.g. "SIVE(SE0003917798) 现金红利". */
const ISIN_PATTERN = /\(([A-Z]{2})[A-Z0-9]{9}\d\)/;

/**
 * A cash event (dividend, withholding tax) on a Stockholm listing. IBKR's
 * base-currency exports leave its currency as "-", so the ISIN's SE prefix
 * is the signal; a SEK currency column is the other.
 */
function isStockholmCashEvent(currency: string, description: string): boolean {
  return currency.toUpperCase() === 'SEK' || ISIN_PATTERN.exec(description)?.[1] === 'SE';
}

function findColumns(header: string[]): Partial<Record<IbkrColumn, number>> {
  const normalized = header.map(normalizeHeader);
  const columns: Partial<Record<IbkrColumn, number>> = {};
  for (const [column, aliases] of Object.entries(COLUMN_ALIASES) as Array<[IbkrColumn, string[]]>) {
    const index = aliases.map((alias) => normalized.indexOf(alias)).find((candidate) => candidate >= 0) ?? -1;
    if (index >= 0) columns[column] = index;
  }
  return columns;
}

function valueAt(row: string[], columns: Partial<Record<IbkrColumn, number>>, column: IbkrColumn): string {
  const index = columns[column];
  return index === undefined ? '' : String(row[index] ?? '').trim();
}

function isPlaceholder(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized === '' || normalized === '-' || normalized === '—' || normalized === '–'
    || normalized === 'n/a' || normalized === 'na' || normalized === 'null';
}

function firstValue(...values: string[]): string {
  return values.find((value) => !isPlaceholder(value)) ?? '';
}

function absoluteDecimal(value: string): string {
  return value.startsWith('-') ? value.slice(1) : value;
}

function parseIbkrDecimal(value: string | undefined, maxPlaces: number): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const normalized = raw
    .replace(/[,$£€]/g, '')
    .replace(/\s+/g, '')
    .replace(/^\((.*)\)$/, '-$1');
  const match = normalized.match(/^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return null;

  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return null;
  let digits = BigInt(`${match[2]}${match[3] ?? ''}`);
  let scale = (match[3] ?? '').length - exponent;
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  if (scale > maxPlaces) {
    const divisor = 10n ** BigInt(scale - maxPlaces);
    const remainder = digits % divisor;
    digits /= divisor;
    if (remainder * 2n >= divisor) digits += 1n;
    scale = maxPlaces;
  }

  if (digits === 0n) return '0';
  const target = 10n ** BigInt(scale);
  const whole = digits / target;
  const fraction = String(digits % target).padStart(scale, '0').replace(/0+$/, '');
  return `${match[1] === '-' ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function parseNumericField(value: string | undefined, places: number, label: string, errors: string[]): string | null {
  if (isPlaceholder(value)) return null;
  const parsed = parseIbkrDecimal(value, places);
  if (parsed === null) errors.push(`${label}无效`);
  return parsed;
}

function sourceSymbol(value: string): string {
  if (isPlaceholder(value)) return '';
  return normalizeTicker(value);
}

function exchangeKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function qualifyTicker(value: string, exchange: string, currency: string, useCurrencyFallback = true): string {
  const raw = sourceSymbol(value);
  if (!raw || raw.includes('.') || raw.includes(':')) return raw;
  const suffix = EXCHANGE_SUFFIXES[exchangeKey(exchange)]
    ?? (useCurrencyFallback && !isUsCurrency(currency) ? CURRENCY_SUFFIXES[currency] : undefined);
  return suffix ? `${raw}.${suffix}` : raw;
}

function validCurrency(value: string): boolean {
  return /^[A-Z]{3}$/.test(value);
}

function inferCurrency(raw: string, description: string, fallback: string, errors: string[]): string {
  if (!isPlaceholder(raw)) {
    const explicit = raw.trim().toUpperCase();
    if (!validCurrency(explicit)) errors.push('币种无效');
    else return explicit;
  }
  const contextual = description.match(/(?:currency|ccy|settled in|in)\s*[:=]?\s*([A-Z]{3})\b/i)?.[1]?.toUpperCase();
  if (contextual && validCurrency(contextual)) return contextual;
  const fallbackCurrency = fallback.trim().toUpperCase();
  return validCurrency(fallbackCurrency) ? fallbackCurrency : 'USD';
}

function actionKind(value: string, amount?: string): 'buy' | 'sell' | LedgerCashEventType | null {
  const normalized = normalizeAction(value);
  return ACTION_ALIASES[normalized]
    ?? ((normalized.includes('dividend reinvest') || normalized.includes('reinvest')) ? 'buy' : null)
    ?? (normalized.includes('dividend') || normalized.includes('payment in lieu') || normalized.includes('股息') ? 'dividend' : null)
    ?? (normalized.includes('interest') || normalized.includes('利息') ? 'interest' : null)
    ?? (normalized.includes('withholding') || normalized.includes('预扣') || normalized.includes('tax') || normalized.includes('税') ? 'tax' : null)
    ?? (normalized.includes('deposit') || normalized.includes('wire received') || normalized.includes('入金') ? 'broker_deposit' : null)
    ?? (normalized.includes('withdrawal') || normalized.includes('wire sent') || normalized.includes('提款') || normalized.includes('取款') ? 'broker_withdrawal' : null)
    ?? (normalized.includes('forex') || normalized.includes('fx') || normalized.includes('换汇') ? 'fx_conversion' : null)
    ?? (normalized.includes('fee') || normalized.includes('commission') || normalized.includes('费用') || normalized.includes('手续费') ? 'fee' : null)
    ?? (normalized.includes('transfer') ? (amount && Number(amount) < 0 ? 'broker_withdrawal' : 'broker_deposit') : null);
}

function ratioToFx(usdAmount: string, sourceAmount: string): string | null {
  const usd = Math.abs(Number(usdAmount));
  const source = Math.abs(Number(sourceAmount));
  if (!Number.isFinite(usd) || !Number.isFinite(source) || source <= 0) return null;
  return fixedDecimal(String(usd / source), 12);
}

function conversionFor(
  currency: string,
  sourceAmount: string,
  explicitUsdAmount: string | null,
  rawFxRate: string | undefined,
  amountIsBaseCurrency: boolean,
  currencyWasMissing: boolean,
  errors: string[],
): { usdAmount: string; fxRate: string } | null {
  const parsedFx = parseNumericField(rawFxRate, 12, '汇率', errors);
  if (parsedFx !== null && Number(parsedFx) <= 0) errors.push('汇率必须为正数');
  if (amountIsBaseCurrency && explicitUsdAmount) {
    if (isUsCurrency(currency)) {
      if (!currencyWasMissing && parsedFx !== null && Math.abs(Number(parsedFx) - 1) > 0.0000001) errors.push('USD 行汇率必须为 1');
      return { usdAmount: explicitUsdAmount, fxRate: '1' };
    }
    if (parsedFx === null || Number(parsedFx) <= 0) {
      if (parsedFx === null) errors.push('非 USD 行缺少汇率');
      return null;
    }
    return { usdAmount: explicitUsdAmount, fxRate: parsedFx };
  }
  if (isUsCurrency(currency)) {
    if (parsedFx !== null && Math.abs(Number(parsedFx) - 1) > 0.0000001) errors.push('USD 行汇率必须为 1');
    return {
      usdAmount: explicitUsdAmount ?? sourceAmount,
      fxRate: '1',
    };
  }

  let fxRate = parsedFx;
  if (!fxRate && explicitUsdAmount) fxRate = ratioToFx(explicitUsdAmount, sourceAmount);
  if (!fxRate) {
    errors.push('非 USD 行缺少 USD 结算金额或汇率');
    return null;
  }
  const usdAmount = explicitUsdAmount ?? decimalMultiply(sourceAmount, fxRate, 10);
  return { usdAmount, fxRate };
}

function tradeIdentity(
  date: string,
  action: string,
  ticker: string,
  shares: string,
  price: string,
  fees: string,
  amount: string,
  currency: string,
  sourcePrice: string,
  sourceAmount: string,
  fxRate: string,
): string {
  const base = ['ibkr', date, normalizeAction(action), ticker, shares, price, fees, amount];
  return isUsCurrency(currency)
    ? makeImportKey(base)
    : makeImportKey([...base, currency, sourcePrice, sourceAmount, fxRate]);
}

function cashIdentity(
  date: string,
  action: string,
  ticker: string,
  amount: string,
  currency: string,
  sourceAmount: string,
  fxRate: string,
): string {
  const base = ['ibkr', date, normalizeAction(action), ticker, amount, currency];
  return isUsCurrency(currency)
    ? makeImportKey(base)
    : makeImportKey([...base, sourceAmount, fxRate]);
}

type IbkrFields = Partial<Record<ImportRowField, string>>;

const GROSS_PROCEEDS_CONTEXT_KEY = 'amount_is_gross_proceeds';
const BASE_CURRENCY_CONTEXT_KEY = 'base_currency';
const BASE_SETTLEMENT_CONTEXT_KEY = 'amount_is_base_currency';
const HEADER_DATA_CONTEXT_KEY = 'header_data';

function rowContextFrom(detection: ImportDetection): IbkrRowContext {
  return {
    amountIsGrossProceeds: detection.context?.[GROSS_PROCEEDS_CONTEXT_KEY] === '1',
    amountIsBaseCurrency: detection.context?.[BASE_SETTLEMENT_CONTEXT_KEY] === '1',
    defaultCurrency: detection.context?.[BASE_CURRENCY_CONTEXT_KEY] ?? 'USD',
  };
}

function parseIbkrRow(sourceIndex: number, fields: IbkrFields, context: IbkrRowContext): ParsedImportRow {
  const description = (fields.description ?? '').trim();
  const actionText = (fields.action ?? '').trim() || description;
  // IBKR books the revaluation of non-base cash as an "FX Translations P&L"
  // adjustment. It is part of the statement's cash change, so it joins the
  // day's FX conversion P&L; without it the ledger misses the statement's
  // ending cash by exactly this amount.
  const isTranslation = isFxTranslationPnlAdjustment(actionText, description);
  const rawAmount = (fields.amount ?? '').trim();
  const rawUsdAmount = (fields.usd_amount ?? '').trim();
  const rawCurrency = (fields.currency ?? '').trim();
  const errors: string[] = [];
  const date = parseDate(fields.date ?? '');
  const rawActionAmount = parseNumericField(firstValue(rawAmount, rawUsdAmount), 10, '金额', []);
  const kind = isTranslation ? 'fx_conversion' : actionKind(actionText, rawActionAmount ?? undefined);
  const currencyWasMissing = isPlaceholder(rawCurrency);
  const currency = inferCurrency(rawCurrency, description, context.defaultCurrency, errors);
  const parsedAmount = parseNumericField(rawAmount, 10, '金额', errors);
  const parsedUsdColumnAmount = parseNumericField(rawUsdAmount, 10, 'USD 金额', errors);
  const explicitUsdAmount = parsedUsdColumnAmount ?? (context.amountIsBaseCurrency ? parsedAmount : null);
  const sourceAmountCandidate = parsedAmount ?? explicitUsdAmount;

  if (!date) errors.push('日期无效');
  if (!kind) errors.push('操作类型无法映射');
  if (sourceAmountCandidate === null) errors.push('缺少金额');

  if (!date || !kind || sourceAmountCandidate === null) {
    return { source_index: sourceIndex, action: actionText, category: 'error', default_status: 'block', reason: errors.join('；') };
  }

  let sourceAmount = sourceAmountCandidate!;
  const parsedFees = parseNumericField(fields.fees, 10, '手续费', errors) ?? '0';
  const feesSource = absoluteDecimal(parsedFees);
  if (Number(feesSource) < 0) errors.push('手续费不能为负数');

  const amountIsGross = context.amountIsGrossProceeds && !explicitUsdAmount;
  if (amountIsGross) sourceAmount = decimalSubtract(sourceAmount, feesSource, 10);

  const conversion = conversionFor(
    currency,
    sourceAmount,
    explicitUsdAmount,
    fields.fx_rate,
    context.amountIsBaseCurrency,
    currencyWasMissing,
    errors,
  );
  if (!conversion) {
    return { source_index: sourceIndex, action: actionText, category: 'error', default_status: 'block', reason: errors.join('；') };
  }
  const usdAmount = conversion.usdAmount;
  const fxRate = conversion.fxRate;
  if (context.amountIsBaseCurrency && !isUsCurrency(currency)) {
    sourceAmount = decimalDivide(usdAmount, fxRate, 10);
  }

  if (kind === 'buy' || kind === 'sell') {
    const parsedShares = parseNumericField(fields.quantity, 10, '股数', errors);
    const sourcePrice = parseNumericField(fields.price, 12, '成交价', errors);
    const ticker = qualifyTicker(fields.symbol ?? '', fields.exchange ?? '', currency);
    const shares = parsedShares ? absoluteDecimal(parsedShares) : null;
    if (!ticker) errors.push('交易缺少证券代码');
    if (!shares || Number(shares) <= 0) errors.push('股数必须为正数');
    if (!sourcePrice || Number(sourcePrice) <= 0) errors.push('成交价必须为正数');
    if (ticker && !/^[A-Z0-9.^-]{1,15}$/.test(ticker)) errors.push('证券代码无效或过长');
    if (Number(feesSource) >= 1000000000000) errors.push('手续费超出数据库精度');
    if (shares && Number(shares) >= 100000000) errors.push('股数超出数据库精度');
    if (sourcePrice && Number(sourcePrice) >= 10000000000) errors.push('成交价超出数据库精度');
    if (Number(usdAmount) === 0) errors.push('交易金额不能为零');

    const canonicalPrice = sourcePrice && !isUsCurrency(currency)
      ? decimalMultiply(sourcePrice, fxRate, 12)
      : sourcePrice;
    const feesUsd = context.amountIsBaseCurrency || isUsCurrency(currency) ? feesSource : decimalMultiply(feesSource, fxRate, 10);
    const computedAmount = shares && canonicalPrice ? signedTradeAmount(kind, shares, canonicalPrice, feesUsd) : null;
    if (computedAmount && Math.abs(Number(decimalSubtract(usdAmount, computedAmount, 10))) > 0.0200001) {
      errors.push(`金额与成交明细不一致（应约为 ${computedAmount} USD）`);
    }
    if ((kind === 'buy' && Number(usdAmount) >= 0) || (kind === 'sell' && Number(usdAmount) <= 0)) {
      errors.push('交易结算金额方向无效');
    }
    if (errors.length > 0 || !date || !shares || !sourcePrice || !canonicalPrice) {
      return { source_index: sourceIndex, action: actionText, category: 'error', default_status: 'block', reason: errors.join('；') };
    }

    const trade: LedgerTrade = {
      source: 'ibkr',
      source_index: sourceIndex,
      effective_date: date,
      side: kind,
      ticker,
      shares: fixedDecimal(shares, 10),
      price: fixedDecimal(canonicalPrice, 12),
      fees_usd: fixedDecimal(feesUsd, 10),
      usd_amount: fixedDecimal(usdAmount, 10),
      source_currency: currency,
      source_price: fixedDecimal(sourcePrice, 12),
      source_amount: fixedDecimal(sourceAmount, 10),
      fx_rate_to_usd: fixedDecimal(fxRate, 12),
      source_action: actionText,
      source_description: description,
      duplicate_ordinal: 0,
      import_key: tradeIdentity(
        date,
        actionText,
        keyTicker(ticker, fields.symbol ?? ''),
        shares,
        canonicalPrice,
        feesUsd,
        usdAmount,
        currency,
        sourcePrice,
        sourceAmount,
        fxRate,
      ),
    };
    return { source_index: sourceIndex, action: actionText, category: 'trade', default_status: 'import', item: trade };
  }

  const qualified = qualifyTicker(fields.symbol ?? '', fields.exchange ?? '', currency, false);
  const ticker = qualified && !qualified.includes('.') && !qualified.includes(':') && isStockholmCashEvent(currency, description)
    ? `${qualified}.${STOCKHOLM_SUFFIX}`
    : qualified;
  const signed = Number(usdAmount);
  if (!Number.isFinite(signed) || signed === 0) errors.push('现金事件金额不能为零');
  if (kind === 'broker_deposit' && signed <= 0) errors.push('入金金额必须为正数');
  if (kind === 'broker_withdrawal' && signed >= 0) errors.push('提款金额必须为负数');
  if ((kind === 'tax' || kind === 'fee') && signed >= 0) errors.push('税费金额必须为负数');
  if (ticker && !/^[A-Z0-9.^-]{1,15}$/.test(ticker)) errors.push('证券代码无效或过长');
  if (errors.length > 0 || !date) {
    return { source_index: sourceIndex, action: actionText, category: 'error', default_status: 'block', reason: errors.join('；') };
  }

  const cashEvent: LedgerCashEvent = {
    source: 'ibkr',
    source_index: sourceIndex,
    effective_date: date,
    event_type: kind,
    ...(ticker ? { ticker } : {}),
    source_currency: currency,
    source_amount: fixedDecimal(sourceAmount, 10),
    usd_amount: fixedDecimal(usdAmount, 10),
    fx_rate_to_usd: fixedDecimal(fxRate, 12),
    source_action: actionText,
    source_description: description,
    duplicate_ordinal: 0,
    import_key: cashIdentity(date, actionText, keyTicker(ticker, fields.symbol ?? ''), usdAmount, currency, sourceAmount, fxRate),
  };
  return { source_index: sourceIndex, action: actionText, category: 'cash_event', default_status: 'import', item: cashEvent };
}

const DATE_HEADERS = new Set(COLUMN_ALIASES.date);

function isHeaderCandidate(row: string[]): boolean {
  // A header needs at least a date, an action and an amount. Most rows are data.
  if (row.length < 3 || !row.some((cell) => DATE_HEADERS.has(normalizeHeader(cell)))) return false;
  const columns = findColumns(row);
  const hasIbkrMarker = columns.currency !== undefined
    || columns.gross_amount !== undefined
    || columns.net_amount !== undefined
    || columns.fx_rate !== undefined
    || headerMarker(row) !== null
    || row.some((cell) => ['account', 'asset category', 'transaction history', 'trades'].includes(normalizeHeader(cell)));
  return hasIbkrMarker
    && columns.date !== undefined
    && columns.action !== undefined
    && (columns.net_amount !== undefined
      || columns.gross_amount !== undefined
      || columns.amount !== undefined
      || columns.usd_amount !== undefined);
}

function headerMarker(row: string[]): { index: number; section: string } | null {
  const index = row.findIndex((cell) => normalizeHeader(cell) === 'header');
  if (index <= 0) return null;
  return { index, section: normalizeHeader(row[index - 1] ?? '') };
}

function rowMatchesSegment(row: string[], marker: { index: number; section: string } | null): boolean {
  if (!marker) return true;
  return normalizeHeader(row[marker.index] ?? '') === 'data'
    && normalizeHeader(row[marker.index - 1] ?? '') === marker.section;
}

function hasRowSignal(row: string[], columns: Partial<Record<IbkrColumn, number>>): boolean {
  return [
    valueAt(row, columns, 'date'),
    valueAt(row, columns, 'action'),
    valueAt(row, columns, 'symbol'),
    valueAt(row, columns, 'quantity'),
    valueAt(row, columns, 'price'),
    valueAt(row, columns, 'gross_amount'),
    valueAt(row, columns, 'net_amount'),
    valueAt(row, columns, 'amount'),
    valueAt(row, columns, 'usd_amount'),
    valueAt(row, columns, 'description'),
  ].some((value) => !isPlaceholder(value));
}

function isFooterRow(row: string[]): boolean {
  const first = normalizeHeader(row[0] ?? '');
  return first === 'total' || first === 'totals' || first === 'trailer' || first === 'footer';
}

function baseCurrencyFrom(rows: string[][]): string {
  for (const row of rows) {
    const normalized = row.map(normalizeHeader);
    for (let index = 0; index < normalized.length; index += 1) {
      if (normalized[index] === 'base currency' || normalized[index] === 'basecurrency' || normalized[index] === '基础货币' || normalized[index] === '基准币种') {
        const candidate = String(row[index + 1] ?? '').trim().toUpperCase();
        if (validCurrency(candidate)) return candidate;
        const next = String(row[index + 2] ?? '').trim().toUpperCase();
        if (validCurrency(next)) return next;
      }
    }
  }
  return 'USD';
}

function isBaseCurrencySettlementTable(
  header: string[],
  columns: Partial<Record<IbkrColumn, number>>,
): boolean {
  if (columns.net_amount === undefined || columns.currency === undefined) return false;
  const netHeader = normalizeHeader(header[columns.net_amount] ?? '');
  const currencyHeader = normalizeHeader(header[columns.currency] ?? '');
  return ['net amount', 'netamount', '净额'].includes(netHeader)
    && ['price currency', 'pricecurrency', '价格货币'].includes(currencyHeader);
}

function chooseTable(text: string): { table: ReturnType<typeof parseDelimited>; headerIndex: number; columns: Partial<Record<IbkrColumn, number>> } {
  const candidates = IBKR_DELIMITERS.map((delimiter) => {
    const table = parseDelimited(text, delimiter);
    const headerIndex = table.rows.findIndex(isHeaderCandidate);
    const score = headerIndex < 0 ? 0 : 100000 - headerIndex * 100 + table.rows[headerIndex].length;
    return { table, headerIndex, score };
  });
  const { table, headerIndex } = candidates.sort((a, b) => b.score - a.score)[0];
  return { table, headerIndex, columns: headerIndex < 0 ? {} : findColumns(table.rows[headerIndex]) };
}

/** Routing needs only the header. Full detection also reads statement cash. */
export function hasIbkrHeader(input: ImportInput): boolean {
  return chooseTable(input.text).headerIndex >= 0;
}

function parseInput(input: ImportInput, existingKeys?: ReadonlySet<string>): IbkrParsedImport {
  const { table, headerIndex, columns } = chooseTable(input.text);
  const headerIndices: number[] = [];
  if (headerIndex >= 0) {
    headerIndices.push(headerIndex);
    for (let i = headerIndex + 1; i < table.rows.length; i++) {
      if (isHeaderCandidate(table.rows[i])) headerIndices.push(i);
    }
  }
  const segmented = headerIndex >= 0 && headerIndices.some((index) => !!headerMarker(table.rows[index]));
  const defaultCurrency = baseCurrencyFrom(table.rows);
  const amountIsBaseCurrency = headerIndex >= 0 && isBaseCurrencySettlementTable(table.rows[headerIndex], columns);
  const amountHeader = headerIndex >= 0
    ? normalizeHeader(table.rows[headerIndex][columns.net_amount ?? columns.gross_amount ?? columns.amount ?? columns.usd_amount ?? -1] ?? '')
    : '';
  const amountIsGrossProceeds = columns.net_amount === undefined
    && (columns.gross_amount !== undefined || amountHeader === 'proceeds' || amountHeader === '收益');
  const detection: ImportDetection = {
    supported: headerIndex >= 0,
    source: 'ibkr',
    format: segmented ? 'ibkr-transaction-history-header-data' : 'ibkr-activity-statement-or-transaction-history',
    confidence: headerIndex >= 0 ? 'high' : 'low',
    delimiter: table.delimiter,
    header_row: headerIndex >= 0 ? headerIndex + 1 : undefined,
    warnings: headerIndex < 0
      ? []
      : [
        ...(segmented ? ['检测到 IBKR Header/Data 多段文件，已按交易和现金事件分段读取。'] : []),
        ...(amountIsBaseCurrency ? ['检测到 IBKR Price Currency/净额格式：净额按 Base Currency 作为已结算金额，汇率仅用于成交价和原币审计。'] : []),
        ...(columns.currency === undefined ? ['文件未提供独立 Currency 列，未声明币种的行按 Base Currency 或 USD 处理。'] : []),
      ],
    context: {
      [GROSS_PROCEEDS_CONTEXT_KEY]: amountIsGrossProceeds ? '1' : '0',
      [BASE_SETTLEMENT_CONTEXT_KEY]: amountIsBaseCurrency ? '1' : '0',
      [BASE_CURRENCY_CONTEXT_KEY]: defaultCurrency,
      [HEADER_DATA_CONTEXT_KEY]: segmented ? '1' : '0',
    },
  };
  const rows: ParsedImportRow[] = [];
  const items: Array<LedgerTrade | LedgerCashEvent> = [];
  const accountBySource = new Map<number, string>();

  if (headerIndex < 0) {
    rows.push({
      source_index: 0,
      action: 'parse-error',
      category: 'error',
      default_status: 'block',
      reason: '未找到包含日期、操作和金额字段的 IBKR 表头。',
    });
    return { detection, rows, warnings: [], columns };
  }

  for (const error of table.errors.filter((entry) => entry.type === 'Quotes')) {
    rows.push({
      source_index: (error.row ?? 0) + 1,
      action: 'parse-error',
      category: 'error',
      default_status: 'block',
      reason: `CSV 引号格式错误：${error.message}`,
    });
  }

  for (let segmentIndex = 0; segmentIndex < headerIndices.length; segmentIndex += 1) {
    const segmentHeaderIndex = headerIndices[segmentIndex];
    const segmentColumns = findColumns(table.rows[segmentHeaderIndex]);
    const marker = headerMarker(table.rows[segmentHeaderIndex]);
    const segmentEnd = headerIndices[segmentIndex + 1] ?? table.rows.length;
    const segmentContext: IbkrRowContext = {
      amountIsGrossProceeds: segmentColumns.net_amount === undefined && segmentColumns.gross_amount !== undefined,
      amountIsBaseCurrency: isBaseCurrencySettlementTable(table.rows[segmentHeaderIndex], segmentColumns),
      defaultCurrency,
    };
    for (let index = segmentHeaderIndex + 1; index < segmentEnd; index += 1) {
      const row = table.rows[index];
      if (row.every((cell) => cell.trim() === '') || !rowMatchesSegment(row, marker) || isFooterRow(row) || !hasRowSignal(row, segmentColumns)) continue;
      const sourceIndex = index + 1;
      const fields: IbkrFields = {
        date: valueAt(row, segmentColumns, 'date'),
        action: valueAt(row, segmentColumns, 'action'),
        symbol: valueAt(row, segmentColumns, 'symbol'),
        quantity: valueAt(row, segmentColumns, 'quantity'),
        price: valueAt(row, segmentColumns, 'price'),
        fees: valueAt(row, segmentColumns, 'fees'),
        amount: segmentContext.amountIsBaseCurrency
          ? firstValue(
            valueAt(row, segmentColumns, 'gross_amount'),
            valueAt(row, segmentColumns, 'amount'),
            valueAt(row, segmentColumns, 'net_amount'),
          )
          : firstValue(
            valueAt(row, segmentColumns, 'net_amount'),
            valueAt(row, segmentColumns, 'amount'),
            valueAt(row, segmentColumns, 'gross_amount'),
          ),
        usd_amount: segmentContext.amountIsBaseCurrency
          ? valueAt(row, segmentColumns, 'net_amount')
          : valueAt(row, segmentColumns, 'usd_amount'),
        currency: valueAt(row, segmentColumns, 'currency'),
        fx_rate: valueAt(row, segmentColumns, 'fx_rate'),
        description: valueAt(row, segmentColumns, 'description'),
      };
      const parsedRow = parseIbkrRow(sourceIndex, fields, segmentContext);
      parsedRow.source_fields = fields;
      const account = valueAt(row, segmentColumns, 'account');
      if (!isPlaceholder(account)) accountBySource.set(sourceIndex, account);
      if (parsedRow.item) items.push(parsedRow.item);
      rows.push(parsedRow);
    }
  }

  alignStockholmCashEvents(items);
  const merged = mergeDailyFxConversion(dropInternalTransfers(items, rows, accountBySource, existingKeys), rows);
  addDuplicateOrdinals(merged);
  const itemBySource = new Map(merged.map((item) => [item.source_index, item]));
  for (const row of rows) {
    const item = itemBySource.get(row.source_index);
    if (item) {
      row.item = item;
      row.default_status = 'import';
    }
  }
  const statement = statementSummary(table.rows);
  if (statement) {
    detection.context = {
      ...detection.context,
      [STATEMENT_CASH_CONTEXT_KEY]: statement.endingCash,
      [STATEMENT_AS_OF_CONTEXT_KEY]: statement.asOf ?? lastItemDate(merged) ?? '',
      ...(statement.openingCash !== null && statement.periodStart && statement.asOf
        ? {
          [STATEMENT_OPENING_CASH_CONTEXT_KEY]: statement.openingCash,
          [STATEMENT_PERIOD_START_CONTEXT_KEY]: statement.periodStart,
          [STATEMENT_OPENING_ROW_CONTEXT_KEY]: String(statement.openingRow),
        }
        : {}),
    };
  }
  return { detection, rows: rows.sort((left, right) => left.source_index - right.source_index), warnings: [], columns };
}

export { STATEMENT_AS_OF_CONTEXT_KEY, STATEMENT_CASH_CONTEXT_KEY } from './common.ts';

/**
 * A dividend or tax row without an ISIN or SEK currency still belongs to a
 * Stockholm listing when the same file trades that symbol as .ST. Only the
 * ticker changes; the key already carries the bare symbol.
 */
function alignStockholmCashEvents(items: ReadonlyArray<LedgerTrade | LedgerCashEvent>): void {
  const suffix = `.${STOCKHOLM_SUFFIX}`;
  const stockholm = new Set(items
    .filter((item): item is LedgerTrade => 'side' in item && item.ticker.endsWith(suffix))
    .map((trade) => trade.ticker.slice(0, -suffix.length)));
  if (stockholm.size === 0) return;
  for (const item of items) {
    if ('event_type' in item && item.ticker && stockholm.has(item.ticker)) item.ticker = `${item.ticker}${suffix}`;
  }
}

/**
 * A multi-account export (one statement covering linked accounts, its
 * summary cash includes every account) shows a transfer between them as a
 * 取款 in one account and a 存款 of the same amount on the same day in the
 * other. Within the combined ledger that is not an external cash flow, so
 * the pair is dropped: written as a deposit and a withdrawal it would
 * inflate net contributions on both sides of the TWR flow series.
 *
 * Only legs IBKR describes as an internal cash transfer pair. An external
 * deposit (电子资金转账, wire, ACH) in one account and an external withdrawal
 * of the same amount in the other on the same day are two real flows.
 *
 * A ledger built from single-account exports already holds one or both legs
 * as an ordinary deposit or withdrawal, under the same import key (the key
 * carries no account). Dropping the pair would then leave that leg
 * unbalanced, so the pair is kept: a leg already in the ledger deduplicates,
 * the other is written, and the two still net to zero.
 */
const INTERNAL_TRANSFER_PATTERN = /现金转账|内部转账|账户间|cash\s+transfer|internal\s+transfer|transfer\s+(?:to|from)\s+(?:account\s+)?u[\d*]/i;
const EXTERNAL_FUNDS_PATTERN = /电子资金|电汇|electronic\s+fund|wire|\bach\b|deposit\s+via|withdrawal\s+via/i;

function isInternalTransferLeg(event: LedgerCashEvent): boolean {
  const text = `${event.source_description} ${event.source_action}`;
  return INTERNAL_TRANSFER_PATTERN.test(text) && !EXTERNAL_FUNDS_PATTERN.test(text);
}

/** The key each item would get from `addDuplicateOrdinals` over `items`. */
function ordinalKeys(items: ReadonlyArray<LedgerTrade | LedgerCashEvent>): Map<LedgerTrade | LedgerCashEvent, string> {
  const counts = new Map<string, number>();
  const keys = new Map<LedgerTrade | LedgerCashEvent, string>();
  for (const item of items) {
    const ordinal = (counts.get(item.import_key) ?? 0) + 1;
    counts.set(item.import_key, ordinal);
    keys.set(item, `${item.import_key}|${ordinal}`);
  }
  return keys;
}

function dropInternalTransfers(
  items: Array<LedgerTrade | LedgerCashEvent>,
  rows: ParsedImportRow[],
  accountBySource: Map<number, string>,
  existingKeys: ReadonlySet<string> = new Set(),
): Array<LedgerTrade | LedgerCashEvent> {
  const transfers = items.filter((item): item is LedgerCashEvent => 'event_type' in item
    && (item.event_type === 'broker_deposit' || item.event_type === 'broker_withdrawal')
    && accountBySource.has(item.source_index)
    && isInternalTransferLeg(item));
  if (transfers.length < 2) return items;
  // The parser has already fixed USD to ten decimal places. Group by date and
  // exact magnitude without converting to floats. Preserve source order on ties.
  const deposits = new Map<string, LedgerCashEvent[]>();
  for (const event of transfers) {
    if (event.event_type !== 'broker_deposit') continue;
    const key = `${event.effective_date}|${event.usd_amount}`;
    const group = deposits.get(key);
    if (group) group.push(event);
    else deposits.set(key, [event]);
  }
  const paired = new Set<LedgerCashEvent>();
  const keyOf = existingKeys.size > 0 ? ordinalKeys(items) : new Map<LedgerTrade | LedgerCashEvent, string>();
  const rowBySource = new Map(rows.map((row) => [row.source_index, row]));
  for (const outgoing of transfers) {
    if (outgoing.event_type !== 'broker_withdrawal') continue;
    const from = accountBySource.get(outgoing.source_index)!;
    const group = deposits.get(`${outgoing.effective_date}|${outgoing.usd_amount.slice(1)}`);
    if (!group) continue;
    const index = group.findIndex((event) => accountBySource.get(event.source_index) !== from);
    if (index < 0) continue;
    const [incoming] = group.splice(index, 1);
    const to = accountBySource.get(incoming.source_index)!;
    const booked = [outgoing, incoming].filter((leg) => existingKeys.has(keyOf.get(leg) ?? ''));
    // A leg already booked must keep its counterpart to preserve the net balance.
    for (const [event, other] of [[outgoing, incoming], [incoming, outgoing]] as const) {
      const row = rowBySource.get(event.source_index)!;
      const reason = `与第 ${other.source_index} 行是账户间内部互转（${from} → ${to}）`;
      if (booked.length === 0) {
        paired.add(event);
        row.item = undefined;
        row.default_status = 'ignore';
        row.reason = `${reason}，合计为 0，不写入。`;
      } else if (!booked.includes(event)) {
        row.reason = `${reason}。账本已按单账户导出记了第 ${other.source_index} 行，补记本行使两笔合计为 0。`;
      }
    }
  }
  return paired.size === 0 ? items : items.filter((item) => !paired.has(item as LedgerCashEvent));
}

/**
 * IBKR lists every FX leg (and the translation adjustment) separately; most
 * are fractions of a cent. They are merged into one internal "换汇损益" event
 * per day, so the ledger stays readable while cash still reconciles. The
 * merged event is attached to the day's first contributing row; the others
 * stay visible in the preview with the reason.
 */
function mergeDailyFxConversion(
  items: Array<LedgerTrade | LedgerCashEvent>,
  rows: ParsedImportRow[],
): Array<LedgerTrade | LedgerCashEvent> {
  const byDate = new Map<string, LedgerCashEvent[]>();
  const kept: Array<LedgerTrade | LedgerCashEvent> = [];
  for (const item of items) {
    if ('event_type' in item && item.event_type === 'fx_conversion') {
      const list = byDate.get(item.effective_date) ?? [];
      list.push(item);
      byDate.set(item.effective_date, list);
    } else {
      kept.push(item);
    }
  }
  if (!byDate.size) return items;
  const rowBySource = new Map(rows.map((row) => [row.source_index, row]));
  for (const [date, events] of byDate) {
    events.sort((a, b) => a.source_index - b.source_index);
    const total = events.reduce((sum, event) => decimalAdd(sum, event.usd_amount, 10), '0');
    const first = events[0];
    const nonZero = Number(total) !== 0;
    if (nonZero) {
      kept.push({
        source: 'ibkr',
        source_index: first.source_index,
        effective_date: date,
        event_type: 'fx_conversion',
        source_currency: 'USD',
        source_amount: fixedDecimal(total, 10),
        usd_amount: fixedDecimal(total, 10),
        fx_rate_to_usd: fixedDecimal('1', 12),
        source_action: '换汇损益（按日合并）',
        source_description: `${events.length} 笔换汇与汇兑调整合并`,
        duplicate_ordinal: 0,
        import_key: makeImportKey(['ibkr', 'fx_conversion', date, fixedDecimal(total, 10)]),
      });
    }
    for (const event of events) {
      const row = rowBySource.get(event.source_index);
      if (!row || (nonZero && event === first)) continue;
      row.item = undefined;
      row.category = 'cash_event';
      row.default_status = 'ignore';
      row.reason = nonZero
        ? `已并入 ${date} 换汇损益（第 ${first.source_index} 行）。`
        : `${date} 换汇损益合计为 0，不写入。`;
    }
  }
  return kept.sort((a, b) => a.source_index - b.source_index);
}

const CHINESE_MONTHS: Record<string, string> = {
  一月: '01', 二月: '02', 三月: '03', 四月: '04', 五月: '05', 六月: '06',
  七月: '07', 八月: '08', 九月: '09', 十月: '10', 十一月: '11', 十二月: '12',
};
const ENGLISH_MONTHS: Record<string, string> = {
  january: '01', february: '02', march: '03', april: '04', may: '05', june: '06',
  july: '07', august: '08', september: '09', october: '10', november: '11', december: '12',
};

/** "九月 24, 2026" / "September 24, 2026" -> 2026-09-24. */
function parseStatementDate(text: string): string | null {
  const match = text.trim().match(/^(\S+)\s+(\d{1,2}),\s*(\d{4})$/);
  if (!match) return parseDate(text);
  const month = CHINESE_MONTHS[match[1]] ?? ENGLISH_MONTHS[match[1].toLowerCase()];
  return month ? `${match[3]}-${month}-${match[2].padStart(2, '0')}` : null;
}

/**
 * The statement's opening and ending cash (base currency), its period, and
 * the source line of the opening cash (anchor rows point back at it).
 */
function statementSummary(tableRows: string[][]): {
  endingCash: string;
  asOf: string | null;
  openingCash: string | null;
  periodStart: string | null;
  openingRow: number;
} | null {
  let endingCash: string | null = null;
  let openingCash: string | null = null;
  let openingRow = 0;
  let asOf: string | null = null;
  let periodStart: string | null = null;
  for (const [index, row] of tableRows.entries()) {
    const field = normalizeHeader(row[2] ?? '');
    const value = String(row[3] ?? '').trim();
    if (normalizeHeader(row[1] ?? '') !== 'data') continue;
    if (field === '期末现金' || field === 'ending cash') {
      const parsed = Number(value.replace(/,/g, ''));
      if (Number.isFinite(parsed)) endingCash = parsed.toFixed(10);
    }
    if (field === '期初现金' || field === 'starting cash' || field === 'beginning cash' || field === 'opening cash') {
      const parsed = Number(value.replace(/,/g, ''));
      if (Number.isFinite(parsed)) {
        openingCash = parsed.toFixed(10);
        openingRow = index + 1;
      }
    }
    if (field === 'period' || field === '期间') {
      const parts = value.split(/\s+-\s+/);
      if (parts.length === 2) periodStart = parseStatementDate(parts[0]);
      const end = parts.at(-1);
      if (end) asOf = parseStatementDate(end);
    }
  }
  return endingCash === null ? null : { endingCash, asOf, openingCash, periodStart, openingRow };
}

function lastItemDate(items: Array<LedgerTrade | LedgerCashEvent>): string | null {
  return items.reduce<string | null>((max, item) => (max === null || item.effective_date > max ? item.effective_date : max), null);
}

export const ibkrImportAdapter: PortfolioImportAdapter<IbkrParsedImport> = {
  source: 'ibkr',

  detect(input) {
    return parseInput(input).detection;
  },

  parse: (input) => parseInput(input),

  normalize(parsed): NormalizedLedger {
    return rowsForItems(parsed.rows);
  },

  audit(input, options) {
    // An append knows the ledger's keys, which decide whether an internal
    // transfer pair can be dropped (see `dropInternalTransfers`).
    const parsed = parseInput(input, (options?.mode ?? 'append') === 'append' ? options?.existing_import_keys : undefined);
    return withStatementAnchor(buildImportPreview(parsed, ibkrImportAdapter.normalize(parsed), options), options);
  },

  reparseRow(sourceIndex, fields, detection) {
    const row = parseIbkrRow(sourceIndex, fields, rowContextFrom(detection));
    row.source_fields = fields;
    if (row.item) addDuplicateOrdinals([row.item]);
    return row;
  },
};
