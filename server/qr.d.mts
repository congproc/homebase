export type QrMatrix = {
  version: number;
  size: number;
  mask: number;
  modules: Uint8Array;
};

export function encodeQr(text: string): QrMatrix;
export function renderTerminalQr(qr: Pick<QrMatrix, 'size' | 'modules'>, options?: {border?: number; invert?: boolean}): string;
export function renderSvgQr(qr: Pick<QrMatrix, 'size' | 'modules'>, options?: {border?: number}): string;
