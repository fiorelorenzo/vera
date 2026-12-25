/**
 * TENANT-ONLY. The room of the matters while only the copy kept on this device is known, which holds none of their words: the
 * first taller on a wide screen, where it opens, so the screen does not jump when they are read.
 */
export default function HeldMatters({ count }: { count: number }) {
  return (
    <div
      aria-hidden="true"
      data-initiative=""
      className="border-border-light divide-border-light mt-4 flex w-full max-w-2xl flex-col divide-y rounded-xl border"
    >
      {Array.from({ length: Math.min(count, 2) }, (_, index) => (
        <div key={index} className={index === 0 ? 'h-16 md:h-72' : 'h-16'} />
      ))}
    </div>
  );
}
