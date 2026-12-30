/** Sampled, scoped memory evidence. Samples are observations, not hard caps. */
const MiB = 1024 * 1024;
const fields = ['rss', 'heapUsed', 'external', 'arrayBuffers'];
const snapshot = (read = process.memoryUsage) => {
  const memory = read();
  return Object.fromEntries(fields.map((key) => [key, Number(memory[key])]));
};
const scope = (read = process.memoryUsage) => {
  const baseline = snapshot(read);
  const peak = { ...baseline };
  let aggregatePeak = baseline.rss;
  const sample = (childRssBytes = 0) => {
    const current = snapshot(read);
    for (const field of fields)
      peak[field] = Math.max(peak[field], current[field]);
    aggregatePeak = Math.max(aggregatePeak, current.rss + childRssBytes);
    return current;
  };
  const result = () => {
    sample();
    return {
      baselineMiB: Object.fromEntries(
        fields.map((x) => [x, baseline[x] / MiB])
      ),
      peakMiB: Object.fromEntries(fields.map((x) => [x, peak[x] / MiB])),
      incrementMiB: Object.fromEntries(
        fields.map((x) => [x, Math.max(0, peak[x] - baseline[x]) / MiB])
      ),
      simultaneousParentChildPeakMiB: aggregatePeak / MiB,
      simultaneousIncrementMiB: Math.max(0, aggregatePeak - baseline.rss) / MiB,
      kind: 'sampled scoped parent memory and simultaneous parent/child RSS',
    };
  };
  return { sample, result };
};
module.exports = { snapshot, scope };
