export const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`missing element ${selector}`);
  return el;
};

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

export const fmt = (v: number, digits = 2) => v.toFixed(digits);
export const fmtInt = (v: number) => Math.round(v).toLocaleString('zh-CN');

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const fmtSeconds = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;

export const ICONS = {
  caret: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5"/></svg>',
  eye: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M1.5 10S5 4.5 10 4.5 18.5 10 18.5 10 15 15.5 10 15.5 1.5 10 1.5 10z"/><circle cx="10" cy="10" r="2.5"/></svg>',
  eyeOff:
    '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 3l14 14M8.3 4.7A8 8 0 0 1 10 4.5c5 0 8.5 5.5 8.5 5.5a14.5 14.5 0 0 1-2.7 3.1M12.4 15.1a7.7 7.7 0 0 1-2.4.4c-5 0-8.5-5.5-8.5-5.5a14.6 14.6 0 0 1 3.4-3.7"/></svg>',
  file: '<svg class="kind file" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.8h5.2L12.5 5v9.2H4zM9 1.8V5h3.5"/></svg>',
  mesh: '<svg class="kind mesh" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.6 8 2.2l5 2.4v6.8L8 13.8l-5-2.4zM3 4.6 8 7l5-2.4M8 7v6.8"/></svg>',
  group: '<svg class="kind group" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 2v2.5M8 11.5V14M2 8h2.5M11.5 8H14"/></svg>',
  camera: '<svg class="kind camera" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5h8.5v6.5H2zM10.5 7.2 14 5.5v5.5l-3.5-1.7"/></svg>',
  light: '<svg class="kind light" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2a4 4 0 0 0-2.3 7.3v1.8h4.6V9.5A4 4 0 0 0 8 2.2zM6.2 13.6h3.6"/></svg>',
  bone: '<svg class="kind bone" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 11.5l7-7M3.2 10.2a1.6 1.6 0 1 0 2.6 2.6M10.2 3.2a1.6 1.6 0 1 1 2.6 2.6"/></svg>',
  close: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15"/></svg>',
};
