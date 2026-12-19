/** The "loxo" wordmark; the source image is 208x120. */
export function Logo({ height = 30, className }: { height?: number; className?: string }) {
  const width = Math.round((height * 208) / 120);
  return (
    <img src="/brand/loxo-wordmark.png" alt="Loxo" width={width} height={height} className={className} draggable={false} />
  );
}
