/**
 * Hover feedback of the tools as plain DOM over the canvas: the point under the cursor, the first point of a
 * measurement and the line to the cursor. Moving them never redraws the scene, which for a sculpt of ten million
 * triangles takes a quarter of a second.
 */
export class ScreenOverlay {
  private readonly root: HTMLElement;
  private readonly cursor: HTMLElement;
  private readonly anchor: HTMLElement;
  private readonly band: HTMLElement;
  private readonly bandLabel: HTMLElement;

  constructor(container: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'screen-overlay';
    const make = (cls: string) => {
      const el = document.createElement('div');
      el.className = cls;
      el.hidden = true;
      this.root.appendChild(el);
      return el;
    };
    this.band = make('so-band');
    this.anchor = make('so-dot so-anchor');
    this.cursor = make('so-dot');
    this.bandLabel = make('so-label');
    container.appendChild(this.root);
  }

  setColor(css: string): void {
    this.root.style.setProperty('--so-color', css);
  }

  showCursor(x: number, y: number, snapped: boolean): void {
    place(this.cursor, x, y);
    this.cursor.classList.toggle('snapped', snapped);
  }

  hideCursor(): void {
    this.cursor.hidden = true;
  }

  showAnchor(x: number, y: number): void {
    place(this.anchor, x, y);
  }

  clearAnchor(): void {
    this.anchor.hidden = true;
  }

  /** dashed line from (x1, y1) to (x2, y2) with a text at its middle */
  showBand(x1: number, y1: number, x2: number, y2: number, text: string): void {
    const len = Math.hypot(x2 - x1, y2 - y1);
    this.band.hidden = false;
    this.band.style.width = `${len}px`;
    this.band.style.transform = `translate(${x1}px, ${y1}px) rotate(${Math.atan2(y2 - y1, x2 - x1)}rad)`;
    this.bandLabel.textContent = text;
    this.bandLabel.hidden = !text;
    this.bandLabel.style.transform = `translate(${(x1 + x2) / 2}px, ${(y1 + y2) / 2}px) translate(-50%, -150%)`;
  }

  hideBand(): void {
    this.band.hidden = true;
    this.bandLabel.hidden = true;
  }

  clear(): void {
    this.cursor.hidden = this.anchor.hidden = true;
    this.hideBand();
  }

  dispose(): void {
    this.root.remove();
  }
}

function place(el: HTMLElement, x: number, y: number): void {
  el.hidden = false;
  el.style.transform = `translate(${x}px, ${y}px)`;
}
