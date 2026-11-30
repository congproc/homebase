import * as React from 'react';
import {Dialog as DialogPrimitive, Switch as SwitchPrimitive} from 'radix-ui';
import {Command as CommandPrimitive} from 'cmdk';
import {Copy, PanelLeft, Search, X} from 'lucide-react';
import {copyText} from '../lib/format';
import type {Level} from '../lib/types';

/* ---------- sidebar ---------- */
type SidebarCtx = {open: boolean; setOpen: React.Dispatch<React.SetStateAction<boolean>>; openMobile: boolean; setOpenMobile: (v: boolean) => void; isMobile: boolean};
const SCtx = React.createContext<SidebarCtx | null>(null);
export const useSidebar = () => { const c = React.useContext(SCtx); if (!c) throw Error('useSidebar outside SidebarProvider'); return c; };

export function SidebarProvider({style, className, children}: {style?: React.CSSProperties; className?: string; children: React.ReactNode}) {
  const [open, setOpen] = React.useState(true);
  const [openMobile, setOpenMobile] = React.useState(false);
  const [isMobile, setIsMobile] = React.useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  React.useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)'), on = () => setIsMobile(mq.matches);
    on(); mq.addEventListener('change', on);
    const key = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'b') { e.preventDefault(); if (mq.matches) setOpenMobile(v => !v); else setOpen(v => !v); } };
    window.addEventListener('keydown', key);
    return () => { mq.removeEventListener('change', on); window.removeEventListener('keydown', key); };
  }, []);
  return <SCtx.Provider value={{open, setOpen, openMobile, setOpenMobile, isMobile}}><div data-slot="sidebar-wrapper" className={className} style={style}>{children}</div></SCtx.Provider>;
}
export function Sidebar({className, children}: {className?: string; children: React.ReactNode}) {
  const {open, openMobile, setOpenMobile, isMobile} = useSidebar();
  return <>{isMobile && openMobile && <div data-slot="sidebar-backdrop" onClick={() => setOpenMobile(false)} />}
    <aside data-slot="sidebar" data-state={!isMobile && !open ? 'collapsed' : 'expanded'} data-mobile-open={isMobile && openMobile ? 'true' : undefined} className={className}>{children}</aside></>;
}
export const SidebarHeader = ({className, ...p}: React.ComponentProps<'div'>) => <div data-slot="sidebar-header" className={className} {...p} />;
export const SidebarContent = ({className, ...p}: React.ComponentProps<'div'>) => <div data-slot="sidebar-content" className={className} {...p} />;
export const SidebarFooter = ({className, ...p}: React.ComponentProps<'div'>) => <div data-slot="sidebar-footer" className={className} {...p} />;
export const SidebarMenu = ({className, ...p}: React.ComponentProps<'ul'>) => <ul data-slot="sidebar-menu" className={className} {...p} />;
export const SidebarMenuItem = ({className, ...p}: React.ComponentProps<'li'>) => <li data-slot="sidebar-menu-item" className={className} {...p} />;
export const SidebarMenuButton = ({isActive, className, ...p}: React.ComponentProps<'button'> & {isActive?: boolean}) => <button type="button" data-slot="sidebar-menu-button" data-active={isActive} className={className} {...p} />;
export function SidebarTrigger({className}: {className?: string}) {
  const {isMobile, setOpen, setOpenMobile} = useSidebar();
  return <button type="button" data-slot="sidebar-trigger" className={className} aria-label="Toggle Sidebar" onClick={() => isMobile ? setOpenMobile(true) : setOpen(v => !v)}><PanelLeft size={16} /></button>;
}

/* ---------- dialog, confirm, command, table, switch ---------- */
export const Dialog = DialogPrimitive.Root;
export function DialogContent({className, children, showCloseButton = true, ...p}: React.ComponentProps<typeof DialogPrimitive.Content> & {showCloseButton?: boolean}) {
  return <DialogPrimitive.Portal><DialogPrimitive.Overlay data-slot="dialog-overlay" />
    <DialogPrimitive.Content data-slot="dialog-content" className={className} {...p}>{children}
      {showCloseButton && <DialogPrimitive.Close data-slot="dialog-close" aria-label="Close"><X size={16} /></DialogPrimitive.Close>}
    </DialogPrimitive.Content></DialogPrimitive.Portal>;
}
export const DialogTitle = ({className, ...p}: React.ComponentProps<typeof DialogPrimitive.Title>) => <DialogPrimitive.Title data-slot="dialog-title" className={className} {...p} />;
export const DialogDescription = ({className, ...p}: React.ComponentProps<typeof DialogPrimitive.Description>) => <DialogPrimitive.Description data-slot="dialog-description" className={className} {...p} />;

type ConfirmOpts = {title: string; body: React.ReactNode; confirm: string; destructive?: boolean};
const CCtx = React.createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false);
export const useConfirm = () => React.useContext(CCtx);
export function ConfirmProvider({children}: {children: React.ReactNode}) {
  const [opts, setOpts] = React.useState<ConfirmOpts | null>(null);
  const res = React.useRef<(v: boolean) => void>(() => {});
  const ask = React.useCallback((o: ConfirmOpts) => new Promise<boolean>(r => { res.current = r; setOpts(o); }), []);
  const close = (v: boolean) => { res.current(v); setOpts(null); };
  return <CCtx.Provider value={ask}>{children}
    <Dialog open={!!opts} onOpenChange={o => !o && close(false)}><DialogContent>
      <DialogTitle>{opts?.title}</DialogTitle><DialogDescription asChild><div className="confirm-body">{opts?.body}</div></DialogDescription>
      <div className="dialog-actions"><button className="button" onClick={() => close(false)}>Cancel</button>
        <button className={`button ${opts?.destructive ? 'destructive' : 'primary'}`} autoFocus onClick={() => close(true)}>{opts?.confirm}</button></div>
    </DialogContent></Dialog></CCtx.Provider>;
}

export const Command = ({className, ...p}: React.ComponentProps<typeof CommandPrimitive>) => <CommandPrimitive data-slot="command" className={className} {...p} />;
export const CommandInput = ({className, ...p}: React.ComponentProps<typeof CommandPrimitive.Input>) => <div data-slot="command-input-wrapper"><Search size={16} style={{opacity: .5}} /><CommandPrimitive.Input data-slot="command-input" className={className} {...p} /></div>;
export const CommandList = ({className, ...p}: React.ComponentProps<typeof CommandPrimitive.List>) => <CommandPrimitive.List data-slot="command-list" className={className} {...p} />;
export const CommandEmpty = (p: React.ComponentProps<typeof CommandPrimitive.Empty>) => <CommandPrimitive.Empty data-slot="command-empty" {...p} />;
export const CommandGroup = ({className, ...p}: React.ComponentProps<typeof CommandPrimitive.Group>) => <CommandPrimitive.Group data-slot="command-group" className={className} {...p} />;
export const CommandItem = ({className, ...p}: React.ComponentProps<typeof CommandPrimitive.Item>) => <CommandPrimitive.Item data-slot="command-item" className={className} {...p} />;
export const CommandShortcut = ({className, ...p}: React.ComponentProps<'span'>) => <span data-slot="command-shortcut" className={className} {...p} />;

export const Table = ({className, ...p}: React.ComponentProps<'table'>) => <div data-slot="table-container"><table data-slot="table" className={className} {...p} /></div>;
export const TableHeader = ({className, ...p}: React.ComponentProps<'thead'>) => <thead data-slot="table-header" className={className} {...p} />;
export const TableBody = ({className, ...p}: React.ComponentProps<'tbody'>) => <tbody data-slot="table-body" className={className} {...p} />;
export const TableRow = ({className, ...p}: React.ComponentProps<'tr'>) => <tr data-slot="table-row" className={className} {...p} />;
export const TableHead = ({className, ...p}: React.ComponentProps<'th'>) => <th data-slot="table-head" className={className} {...p} />;
export const TableCell = ({className, ...p}: React.ComponentProps<'td'>) => <td data-slot="table-cell" className={className} {...p} />;
export const Switch = ({className, ...p}: React.ComponentProps<typeof SwitchPrimitive.Root>) => <SwitchPrimitive.Root data-slot="switch" className={className} {...p}><SwitchPrimitive.Thumb data-slot="switch-thumb" /></SwitchPrimitive.Root>;

export const SetupCommand = ({hint, command, small, msg = 'Setup command copied'}: {hint?: string; command: string; small?: boolean; msg?: string}) => (
  <div className="setup-command">{hint && <span className="control-hint">{hint}</span>}<code>{command}</code>
    <button className={`button${small ? ' small' : ''}`} aria-label="Copy command" title="Copy" onClick={() => copyText(command, msg)}><Copy size={small ? 13 : 14} /></button></div>
);

/* ---------- motion, brand logo & agent icons ---------- */
export function Num({value, format = v => String(Math.round(v))}: {value: number; format?: (v: number) => string}) {
  const [val, setVal] = React.useState(value);
  const shown = React.useRef(value);
  React.useEffect(() => {
    const red = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!Number.isFinite(value) || red || Math.abs(value - shown.current) < 1e-9) { shown.current = value; setVal(value); return; }
    const from = shown.current, t0 = performance.now(); let raf = 0;
    const step = (t: number) => { const k = Math.min(1, (t - t0) / 600); shown.current = from + (value - from) * (1 - (1 - k) ** 3); setVal(shown.current); if (k < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step); return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(val)}</>;
}

const ARCH = 'M60 36H96V92A68 68 0 0 1 196 152V220H160V152A32 32 0 0 0 96 152V220H60Z';
const ARCH_SM = 'M52 32H98V86A74 74 0 0 1 204 152V224H160V152A31 31 0 0 0 98 152V224H52Z';
const HEX: Record<Level, string> = {ok: '#101113', warn: '#c47f12', critical: '#d0432b', offline: '#d0432b', pending: '#101113'};
export const LogoMark = ({level = 'ok', size = 18, className = ''}: {level?: Level; size?: number; className?: string}) => (
  <svg className={`logo-mark ${className}`} width={size} height={size} viewBox="36 30 184 196" aria-hidden="true"><path d={ARCH} fill="currentColor" /><circle className={`logo-light level-${level}`} cx="128" cy="194" r="18" /></svg>
);
export function useStatusFavicon(level: Level) {
  React.useEffect(() => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="60" fill="#d1ee97"/><g transform="translate(28.16 28.16) scale(.78)"><path fill="#101113" d="${ARCH_SM}"/><circle cx="129" cy="196" r="${level === 'ok' || level === 'pending' ? 22 : 30}" fill="${HEX[level]}"/></g></svg>`;
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; link.type = 'image/svg+xml'; document.head.appendChild(link); }
    link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }, [level]);
}

const CLAUDE_D = 'M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z';
const CODEX_D = 'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z';
const OLLAMA_D = 'M16.361 10.26a.894.894 0 0 0-.558.47l-.072.148.001.207c0 .193.004.217.059.353.076.193.152.312.291.448.24.238.51.3.872.205a.86.86 0 0 0 .517-.436.752.752 0 0 0 .08-.498c-.064-.453-.33-.782-.724-.897a1.06 1.06 0 0 0-.466 0zm-9.203.005c-.305.096-.533.32-.65.639a1.187 1.187 0 0 0-.06.52c.057.309.31.59.598.667.362.095.632.033.872-.205.14-.136.215-.255.291-.448.055-.136.059-.16.059-.353l.001-.207-.072-.148a.894.894 0 0 0-.565-.472 1.02 1.02 0 0 0-.474.007Zm4.184 2c-.131.071-.223.25-.195.383.031.143.157.288.353.407.105.063.112.072.117.136.004.038-.01.146-.029.243-.02.094-.036.194-.036.222.002.074.07.195.143.253.064.052.076.054.255.059.164.005.198.001.264-.03.169-.082.212-.234.15-.525-.052-.243-.042-.28.087-.355.137-.08.281-.219.324-.314a.365.365 0 0 0-.175-.48.394.394 0 0 0-.181-.033c-.126 0-.207.03-.355.124l-.085.053-.053-.032c-.219-.13-.259-.145-.391-.143a.396.396 0 0 0-.193.032zm.39-2.195c-.373.036-.475.05-.654.086-.291.06-.68.195-.951.328-.94.46-1.589 1.226-1.787 2.114-.04.176-.045.234-.045.53 0 .294.005.357.043.524.264 1.16 1.332 2.017 2.714 2.173.3.033 1.596.033 1.896 0 1.11-.125 2.064-.727 2.493-1.571.114-.226.169-.372.22-.602.039-.167.044-.23.044-.523 0-.297-.005-.355-.045-.531-.288-1.29-1.539-2.304-3.072-2.497a6.873 6.873 0 0 0-.855-.031zm.645.937a3.283 3.283 0 0 1 1.44.514c.223.148.537.458.671.662.166.251.26.508.303.82.02.143.01.251-.043.482-.08.345-.332.705-.672.957a3.115 3.115 0 0 1-.689.348c-.382.122-.632.144-1.525.138-.582-.006-.686-.01-.853-.042-.57-.107-1.022-.334-1.35-.68-.264-.28-.385-.535-.45-.946-.03-.192.025-.509.137-.776.136-.326.488-.73.836-.963.403-.269.934-.46 1.422-.512.187-.02.586-.02.773-.002zm-5.503-11a1.653 1.653 0 0 0-.683.298C5.617.74 5.173 1.666 4.985 2.819c-.07.436-.119 1.04-.119 1.503 0 .544.064 1.24.155 1.721.02.107.031.202.023.208a8.12 8.12 0 0 1-.187.152 5.324 5.324 0 0 0-.949 1.02 5.49 5.49 0 0 0-.94 2.339 6.625 6.625 0 0 0-.023 1.357c.091.78.325 1.438.727 2.04l.13.195-.037.064c-.269.452-.498 1.105-.605 1.732-.084.496-.095.629-.095 1.294 0 .67.009.803.088 1.266.095.555.288 1.143.503 1.534.071.128.243.393.264.407.007.003-.014.067-.046.141a7.405 7.405 0 0 0-.548 1.873c-.062.417-.071.552-.071.991 0 .56.031.832.148 1.279L3.42 24h1.478l-.05-.091c-.297-.552-.325-1.575-.068-2.597.117-.472.25-.819.498-1.296l.148-.29v-.177c0-.165-.003-.184-.057-.293a.915.915 0 0 0-.194-.25 1.74 1.74 0 0 1-.385-.543c-.424-.92-.506-2.286-.208-3.451.124-.486.329-.918.544-1.154a.787.787 0 0 0 .223-.531c0-.195-.07-.355-.224-.522a3.136 3.136 0 0 1-.817-1.729c-.14-.96.114-2.005.69-2.834.563-.814 1.353-1.336 2.237-1.475.199-.033.57-.028.776.01.226.04.367.028.512-.041.179-.085.268-.19.374-.431.093-.215.165-.333.36-.576.234-.29.46-.489.822-.729.413-.27.884-.467 1.352-.561.17-.035.25-.04.569-.04.319 0 .398.005.569.04a4.07 4.07 0 0 1 1.914.997c.117.109.398.457.488.602.034.057.095.177.132.267.105.241.195.346.374.43.14.068.286.082.503.045.343-.058.607-.053.943.016 1.144.23 2.14 1.173 2.581 2.437.385 1.108.276 2.267-.296 3.153-.097.15-.193.27-.333.419-.301.322-.301.722-.001 1.053.493.539.801 1.866.708 3.036-.062.772-.26 1.463-.533 1.854a2.096 2.096 0 0 1-.224.258.916.916 0 0 0-.194.25c-.054.109-.057.128-.057.293v.178l.148.29c.248.476.38.823.498 1.295.253 1.008.231 2.01-.059 2.581a.845.845 0 0 0-.044.098c0 .006.329.009.732.009h.73l.02-.074.036-.134c.019-.076.057-.3.088-.516.029-.217.029-1.016 0-1.258-.11-.875-.295-1.57-.597-2.226-.032-.074-.053-.138-.046-.141.008-.005.057-.074.108-.152.376-.569.607-1.284.724-2.228.031-.26.031-1.378 0-1.628-.083-.645-.182-1.082-.348-1.525a6.083 6.083 0 0 0-.329-.7l-.038-.064.131-.194c.402-.604.636-1.262.727-2.04a6.625 6.625 0 0 0-.024-1.358 5.512 5.512 0 0 0-.939-2.339 5.325 5.325 0 0 0-.95-1.02 8.097 8.097 0 0 1-.186-.152.692.692 0 0 1 .023-.208c.208-1.087.201-2.443-.017-3.503-.19-.924-.535-1.658-.98-2.082-.354-.338-.716-.482-1.15-.455-.996.059-1.8 1.205-2.116 3.01a6.805 6.805 0 0 0-.097.726c0 .036-.007.066-.015.066a.96.96 0 0 1-.149-.078A4.857 4.857 0 0 0 12 3.03c-.832 0-1.687.243-2.456.698a.958.958 0 0 1-.148.078c-.008 0-.015-.03-.015-.066a6.71 6.71 0 0 0-.097-.725C8.997 1.392 8.337.319 7.46.048a2.096 2.096 0 0 0-.585-.041Zm.293 1.402c.248.197.523.759.682 1.388.03.113.06.244.069.292.007.047.026.152.041.233.067.365.098.76.102 1.24l.002.475-.12.175-.118.178h-.278c-.324 0-.646.041-.954.124l-.238.06c-.033.007-.038-.003-.057-.144a8.438 8.438 0 0 1 .016-2.323c.124-.788.413-1.501.696-1.711.067-.05.079-.049.157.013zm9.825-.012c.17.126.358.46.498.888.28.854.36 2.028.212 3.145-.019.14-.024.151-.057.144l-.238-.06a3.693 3.693 0 0 0-.954-.124h-.278l-.119-.178-.119-.175.002-.474c.004-.669.066-1.19.214-1.772.157-.623.434-1.185.68-1.382.078-.062.09-.063.159-.012z';
const AG_SVG = '<mask height="23" id="AG-0" maskUnits="userSpaceOnUse" width="24" x="0" y="1"><path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" fill="#fff"/></mask><g mask="url(#AG-0)"><g filter="url(#AG-1)"><path d="M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z" fill="#FFE432"/></g><g filter="url(#AG-2)"><path d="M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z" fill="#FC413D"/></g><g filter="url(#AG-3)"><path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C"/></g><g filter="url(#AG-5)"><path d="M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z" fill="#00B95C"/></g><g filter="url(#AG-6)"><path d="M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z" fill="#3186FF"/></g><g filter="url(#AG-7)"><path d="M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z" fill="#FBBC04"/></g><g filter="url(#AG-8)"><path d="M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z" fill="#3186FF"/></g><g filter="url(#AG-9)"><path d="M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z" fill="#749BFF"/></g><g filter="url(#AG-10)"><path d="M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z" fill="#FC413D"/></g><g filter="url(#AG-11)"><path d="M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z" fill="#FFEE48"/></g></g><defs><filter id="AG-1" filterUnits="userSpaceOnUse" x="-3.3" y="-11.9" width="19.8" height="17.6"><feGaussianBlur stdDeviation="1.1"/></filter><filter id="AG-2" filterUnits="userSpaceOnUse" x="4.3" y="-13.5" width="38.9" height="38.6"><feGaussianBlur stdDeviation="5.4"/></filter><filter id="AG-3" filterUnits="userSpaceOnUse" x="-21.9" y="-10.6" width="41" height="36.5"><feGaussianBlur stdDeviation="4.6"/></filter><filter id="AG-5" filterUnits="userSpaceOnUse" x="-19.1" y="-10.3" width="36.6" height="36.6"><feGaussianBlur stdDeviation="4.6"/></filter><filter id="AG-6" filterUnits="userSpaceOnUse" x="1" y="8.8" width="33.5" height="34.1"><feGaussianBlur stdDeviation="4.4"/></filter><filter id="AG-7" filterUnits="userSpaceOnUse" x="-6.1" y="-21.7" width="36" height="35.3"><feGaussianBlur stdDeviation="4"/></filter><filter id="AG-8" filterUnits="userSpaceOnUse" x="-12" y="-.5" width="45.1" height="46.5"><feGaussianBlur stdDeviation="3.5"/></filter><filter id="AG-9" filterUnits="userSpaceOnUse" x="10.5" y=".6" width="25.1" height="24.1"><feGaussianBlur stdDeviation="3.2"/></filter><filter id="AG-10" filterUnits="userSpaceOnUse" x="5.8" y="-12.5" width="33.5" height="30"><feGaussianBlur stdDeviation="2.7"/></filter><filter id="AG-11" filterUnits="userSpaceOnUse" x="-8.4" y="-8.9" width="22.2" height="26.2"><feGaussianBlur stdDeviation="3.3"/></filter></defs>';
const Mark = ({d, size = 21, fill = 'currentColor', evenOdd = true}: {d: string; size?: number; fill?: string; evenOdd?: boolean}) =>
  <svg viewBox="0 0 24 24" width={size} height={size} fill={fill} fillRule={evenOdd ? 'evenodd' : undefined} aria-hidden="true"><path d={d} clipRule={evenOdd ? 'evenodd' : undefined} /></svg>;
export const ClaudeIcon = ({size = 21}: {size?: number}) => <Mark d={CLAUDE_D} size={size} fill="#D97757" />;
export const CodexIcon = ({size = 21}: {size?: number}) => <Mark d={CODEX_D} size={size} />;
export const OllamaIcon = ({size = 22}: {size?: number}) => <Mark d={OLLAMA_D} size={size} evenOdd={false} />;
export function AntigravityIcon({size = 21}: {size?: number}) {
  const p = 'ag' + React.useId().replace(/[^a-zA-Z0-9]/g, '');
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" dangerouslySetInnerHTML={{__html: AG_SVG.replace(/AG-/g, p + '-')}} />;
}
