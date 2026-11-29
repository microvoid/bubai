export type IslandFrame = { x: number; y: number; width: number; height: number };

export function islandFrame({ width, height, topInset, iosPhone }: {
  width: number; height: number; topInset: number; iosPhone: boolean;
}): IslandFrame | null {
  if (!iosPhone || width >= height || width >= 600 || topInset <= 50) return null;
  return { x: (width - 120) / 2, y: 11 + Math.max(0, topInset - 59), width: 120, height: 36 };
}

type Capsule = { centerY: number; width: number; height: number };
type Surface = { island: Capsule; toast: Capsule; blend: number };

export function toastSurface(frame: IslandFrame, width: number, height: number, targetTop: number, travel: number, reveal: number): Surface {
  const centerY = frame.y + frame.height / 2;
  const startWidth = Math.min(frame.height, width);
  const progress = Math.max(0, Math.min(travel, 1));
  return {
    island: { centerY, width: frame.width, height: frame.height },
    toast: {
      centerY: centerY + (targetTop + height / 2 - centerY) * travel,
      width: startWidth + (width - startWidth) * reveal,
      height: frame.height + (height - frame.height) * reveal,
    },
    blend: 128 * progress * (1 - progress),
  };
}

function capsuleDistance(x: number, y: number, cap: Capsule) {
  const radius = Math.min(cap.width, cap.height) / 2;
  const dx = Math.abs(x) - cap.width / 2 + radius;
  const dy = Math.abs(y - cap.centerY) - cap.height / 2 + radius;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}

// Buzz's toast_island.frag smooth union. At rest the screen only paints the toast.
export function toastDistance(x: number, y: number, { island, toast, blend }: Surface) {
  const b = capsuleDistance(x, y, toast);
  if (blend <= 0.001) return b;
  const a = capsuleDistance(x, y, island);
  const h = Math.max(blend - Math.abs(a - b), 0) / blend;
  return Math.min(a, b) - h * h * blend * 0.25;
}

// The two capsules share their horizontal center. Scan one symmetric contour
// per row and leave a gap between subpaths as soon as the droplet separates.
export function toastContour(surface: Surface, centerX: number) {
  const { island, toast, blend } = surface;
  const reach = blend / 4 + 1;
  const start = Math.floor(Math.min(island.centerY - island.height / 2, toast.centerY - toast.height / 2) - reach);
  const end = Math.ceil(Math.max(island.centerY + island.height / 2, toast.centerY + toast.height / 2) + reach);
  const far = Math.max(toast.width, island.width) / 2 + reach;
  const paths: string[] = [];
  let right: string[] = [], left: string[] = [];
  function close() {
    if (right.length) paths.push('M' + right.concat(left.reverse()).join('L') + 'Z');
    right = []; left = [];
  }
  function addRow(y: number) {
    let lo = 0, hi = far;
    while (hi - lo > 0.05) {
      const mid = (lo + hi) / 2;
      if (toastDistance(mid, y, surface) <= 0) lo = mid;
      else hi = mid;
    }
    right.push((centerX + lo).toFixed(2) + ' ' + y.toFixed(2));
    left.push((centerX - lo).toFixed(2) + ' ' + y.toFixed(2));
  }
  // Include the true flat top and bottom of each capsule. Rounding their y
  // positions to the nearest scan line shaves a visible strip off wide toasts.
  function edge(inside: number, outside: number) {
    while (Math.abs(outside - inside) > 0.005) {
      const mid = (outside + inside) / 2;
      if (toastDistance(0, mid, surface) <= 0) inside = mid;
      else outside = mid;
    }
    return inside;
  }
  const step = 0.5;
  let previousInside = false;
  for (let y = start; y <= end; y += step) {
    const inside = toastDistance(0, y, surface) <= 0;
    if (inside && !previousInside) addRow(edge(y, y - step));
    if (inside) addRow(y);
    if (!inside && previousInside) { addRow(edge(y - step, y)); close(); }
    previousInside = inside;
  }
  close();
  return paths.join('');
}
