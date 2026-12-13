// Decorative-by-default icon set.
//
// Every lucide-react icon renders a bare <svg>. With no role and no name,
// Chrome maps that to `role=image` with an empty accessible name, so a screen
// reader announces "image" once per icon -- 71 times on /transactions/all. The
// axe scans never caught it: axe's `svg-img-alt` rule only fires on
// `svg[role="img"]`, and these have no role at all. It was found by the
// accessibility-tree audit in `docs/accessibility/probes/ax-tree-audit.mjs`.
//
// Every icon in this application is decorative: the audit found zero unnamed
// interactive controls, which means every icon-only control already carries its
// own label. So the right default is to hide icons from the accessibility tree
// entirely, and this module is where that default lives.
//
// Import icons from here, never from 'lucide-react' directly. The defaults are
// applied before the spread, so a call site that genuinely needs a meaningful
// icon can still pass `aria-hidden={false}` together with a label.
//
// Icons are re-exported one by one rather than with `export *` so the bundler
// keeps tree-shaking them; `npm run test:release-budget` guards the weight.

import { forwardRef } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';
import * as Icons from 'lucide-react';

export type { LucideIcon, LucideProps };

function decorative(Base: LucideIcon, displayName: string): LucideIcon {
  const Icon = forwardRef<SVGSVGElement, LucideProps>((props, ref) => (
    <Base aria-hidden="true" focusable="false" {...props} ref={ref} />
  ));
  Icon.displayName = displayName;
  return Icon as unknown as LucideIcon;
}

export const Activity = /* @__PURE__ */ decorative(Icons.Activity, 'Activity');
export const AlertTriangle = /* @__PURE__ */ decorative(Icons.AlertTriangle, 'AlertTriangle');
export const ArrowDown = /* @__PURE__ */ decorative(Icons.ArrowDown, 'ArrowDown');
export const ArrowLeft = /* @__PURE__ */ decorative(Icons.ArrowLeft, 'ArrowLeft');
export const ArrowRight = /* @__PURE__ */ decorative(Icons.ArrowRight, 'ArrowRight');
export const ArrowUp = /* @__PURE__ */ decorative(Icons.ArrowUp, 'ArrowUp');
export const ArrowUpRight = /* @__PURE__ */ decorative(Icons.ArrowUpRight, 'ArrowUpRight');
export const Ban = /* @__PURE__ */ decorative(Icons.Ban, 'Ban');
export const BarChart3 = /* @__PURE__ */ decorative(Icons.BarChart3, 'BarChart3');
export const Beaker = /* @__PURE__ */ decorative(Icons.Beaker, 'Beaker');
export const BookOpen = /* @__PURE__ */ decorative(Icons.BookOpen, 'BookOpen');
export const Briefcase = /* @__PURE__ */ decorative(Icons.Briefcase, 'Briefcase');
export const Calculator = /* @__PURE__ */ decorative(Icons.Calculator, 'Calculator');
export const CalendarDays = /* @__PURE__ */ decorative(Icons.CalendarDays, 'CalendarDays');
export const Check = /* @__PURE__ */ decorative(Icons.Check, 'Check');
export const CheckCircle2 = /* @__PURE__ */ decorative(Icons.CheckCircle2, 'CheckCircle2');
export const ChevronDown = /* @__PURE__ */ decorative(Icons.ChevronDown, 'ChevronDown');
export const ChevronLeft = /* @__PURE__ */ decorative(Icons.ChevronLeft, 'ChevronLeft');
export const ChevronRight = /* @__PURE__ */ decorative(Icons.ChevronRight, 'ChevronRight');
export const ChevronUp = /* @__PURE__ */ decorative(Icons.ChevronUp, 'ChevronUp');
export const ChevronsUpDown = /* @__PURE__ */ decorative(Icons.ChevronsUpDown, 'ChevronsUpDown');
export const Clock = /* @__PURE__ */ decorative(Icons.Clock, 'Clock');
export const Columns3 = /* @__PURE__ */ decorative(Icons.Columns3, 'Columns3');
export const Copy = /* @__PURE__ */ decorative(Icons.Copy, 'Copy');
export const Database = /* @__PURE__ */ decorative(Icons.Database, 'Database');
export const Download = /* @__PURE__ */ decorative(Icons.Download, 'Download');
export const EyeOff = /* @__PURE__ */ decorative(Icons.EyeOff, 'EyeOff');
export const FileCheck2 = /* @__PURE__ */ decorative(Icons.FileCheck2, 'FileCheck2');
export const FileSpreadsheet = /* @__PURE__ */ decorative(Icons.FileSpreadsheet, 'FileSpreadsheet');
export const FileUp = /* @__PURE__ */ decorative(Icons.FileUp, 'FileUp');
export const Info = /* @__PURE__ */ decorative(Icons.Info, 'Info');
export const KeyRound = /* @__PURE__ */ decorative(Icons.KeyRound, 'KeyRound');
export const Laptop = /* @__PURE__ */ decorative(Icons.Laptop, 'Laptop');
export const Layers = /* @__PURE__ */ decorative(Icons.Layers, 'Layers');
export const LayoutDashboard = /* @__PURE__ */ decorative(Icons.LayoutDashboard, 'LayoutDashboard');
export const LineChart = /* @__PURE__ */ decorative(Icons.LineChart, 'LineChart');
export const List = /* @__PURE__ */ decorative(Icons.List, 'List');
export const LoaderCircle = /* @__PURE__ */ decorative(Icons.LoaderCircle, 'LoaderCircle');
export const LockKeyhole = /* @__PURE__ */ decorative(Icons.LockKeyhole, 'LockKeyhole');
export const LogOut = /* @__PURE__ */ decorative(Icons.LogOut, 'LogOut');
export const Mail = /* @__PURE__ */ decorative(Icons.Mail, 'Mail');
export const Minus = /* @__PURE__ */ decorative(Icons.Minus, 'Minus');
export const Monitor = /* @__PURE__ */ decorative(Icons.Monitor, 'Monitor');
export const Moon = /* @__PURE__ */ decorative(Icons.Moon, 'Moon');
export const MoreVertical = /* @__PURE__ */ decorative(Icons.MoreVertical, 'MoreVertical');
export const PanelLeftClose = /* @__PURE__ */ decorative(Icons.PanelLeftClose, 'PanelLeftClose');
export const PanelLeftOpen = /* @__PURE__ */ decorative(Icons.PanelLeftOpen, 'PanelLeftOpen');
export const Pencil = /* @__PURE__ */ decorative(Icons.Pencil, 'Pencil');
export const Plus = /* @__PURE__ */ decorative(Icons.Plus, 'Plus');
export const PlusCircle = /* @__PURE__ */ decorative(Icons.PlusCircle, 'PlusCircle');
export const RefreshCw = /* @__PURE__ */ decorative(Icons.RefreshCw, 'RefreshCw');
export const RotateCcw = /* @__PURE__ */ decorative(Icons.RotateCcw, 'RotateCcw');
export const Scale = /* @__PURE__ */ decorative(Icons.Scale, 'Scale');
export const Search = /* @__PURE__ */ decorative(Icons.Search, 'Search');
export const Settings = /* @__PURE__ */ decorative(Icons.Settings, 'Settings');
export const ShieldCheck = /* @__PURE__ */ decorative(Icons.ShieldCheck, 'ShieldCheck');
export const ShieldQuestion = /* @__PURE__ */ decorative(Icons.ShieldQuestion, 'ShieldQuestion');
export const Sun = /* @__PURE__ */ decorative(Icons.Sun, 'Sun');
export const Target = /* @__PURE__ */ decorative(Icons.Target, 'Target');
export const Trash2 = /* @__PURE__ */ decorative(Icons.Trash2, 'Trash2');
export const TrendingDown = /* @__PURE__ */ decorative(Icons.TrendingDown, 'TrendingDown');
export const TrendingUp = /* @__PURE__ */ decorative(Icons.TrendingUp, 'TrendingUp');
export const TriangleAlert = /* @__PURE__ */ decorative(Icons.TriangleAlert, 'TriangleAlert');
export const Upload = /* @__PURE__ */ decorative(Icons.Upload, 'Upload');
export const UserRound = /* @__PURE__ */ decorative(Icons.UserRound, 'UserRound');
export const WalletCards = /* @__PURE__ */ decorative(Icons.WalletCards, 'WalletCards');
export const Wifi = /* @__PURE__ */ decorative(Icons.Wifi, 'Wifi');
export const X = /* @__PURE__ */ decorative(Icons.X, 'X');
