// Match Buzz's top-anchored QR portal. The camera keeps its final square size
// while the opening mask expands around it.
export function scannerPortalTarget(
  width: number,
  height: number,
  island: { y: number; height: number },
) {
  const edge = 15;
  const side = Math.min(width - 2 * edge, Math.max(island.height, height - island.y - edge));
  return { x: edge, y: island.y, width: side, height: side, cornerRadius: 40 };
}

export function scannerSpring(closing: boolean) {
  // Same critically damped spring as SpringDescription.withDurationAndBounce.
  const omega = (2 * Math.PI) / (closing ? 0.18 : 0.23);
  return { stiffness: omega * omega, damping: 2 * omega, mass: 1, overshootClamping: true,
    restDisplacementThreshold: 0.001, restSpeedThreshold: 0.02 };
}
