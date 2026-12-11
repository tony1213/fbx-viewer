import type { Viewer } from './viewer';

export function download(blob: Blob, fileName: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // the download reads the blob after the click: big files need a while
  setTimeout(() => URL.revokeObjectURL(a.href), 120_000);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** PNG of the current view on the viewport background, including measurement labels. */
export async function screenshot(viewer: Viewer, baseName: string): Promise<void> {
  viewer.renderNow();
  const src = viewer.renderer.domElement;
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, out.height);
  grad.addColorStop(0, '#fdfdfe');
  grad.addColorStop(1, '#dfe5ee');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(src, 0, 0);

  // CSS2D labels are DOM elements: paint them at their on-screen positions
  const scale = src.width / Math.max(1, src.clientWidth);
  const origin = src.getBoundingClientRect();
  const font = getComputedStyle(document.body).fontFamily;
  // landmark dots
  for (const el of viewer.labelRenderer.domElement.querySelectorAll<HTMLElement>('.landmark-dot')) {
    if (!el.isConnected || el.closest<HTMLElement>('.landmark')?.style.display === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const style = getComputedStyle(el);
    ctx.globalAlpha = Number(getComputedStyle(el.closest('.landmark')!).opacity) || 1;
    ctx.beginPath();
    ctx.arc((r.left + r.width / 2 - origin.left) * scale, (r.top + r.height / 2 - origin.top) * scale, (r.width / 2) * scale, 0, Math.PI * 2);
    ctx.fillStyle = style.backgroundColor;
    ctx.fill();
    ctx.lineWidth = 2 * scale;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  for (const el of viewer.labelRenderer.domElement.querySelectorAll<HTMLElement>('.measure-label, .landmark-label')) {
    if (el.style.display === 'none' || !el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const x = (r.left - origin.left) * scale;
    const y = (r.top - origin.top) * scale;
    const style = getComputedStyle(el);
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.strokeStyle = style.borderTopColor;
    ctx.lineWidth = 1.5 * scale;
    roundRect(ctx, x, y, r.width * scale, r.height * scale, 6 * scale);
    ctx.fill();
    ctx.stroke();
    ctx.textBaseline = 'top';
    const lines = el.innerText.split('\n').filter(Boolean);
    lines.forEach((line, i) => {
      ctx.font = `${i === 0 ? 600 : 500} ${12 * scale}px ${font}`;
      ctx.fillStyle = i === 0 ? '#1d2330' : '#6b3fa0';
      ctx.fillText(line, x + 7 * scale, y + (3 + i * 16) * scale);
    });
  }
  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('截图失败');
  download(blob, `${baseName}.png`);
  viewer.requestRender();
}
