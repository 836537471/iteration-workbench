export const DEPARTMENT = 'SOM';

export function isInIteration(item) {
  return item.iterationMembership?.status !== 'out_of_scope' || item.iterationMembership.version !== item.version;
}

export function isIterationVersion(value) {
  if (typeof value !== 'string' || !/^20\d{6}$/.test(value)) return false;
  const day = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === day;
}

export function iterationVersion(label) {
  if (typeof label !== 'string' || !label.startsWith(DEPARTMENT + '-')) return null;
  const version = label.slice(DEPARTMENT.length + 1);
  return isIterationVersion(version) ? version : null;
}

// Choose actual catalog entries: the current delivery date and the following one.
// Far-future iterations may already exist; they are not the next iteration.
export function upcomingIterations(labels, now = Date.now()) {
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '');
  return [...new Set(labels.map(iterationVersion).filter(Boolean))].sort().filter(version => version >= today).slice(0, 2);
}

export function listIterations(items) {
  return [...new Set(items.map(item => item.version))].filter(isIterationVersion).sort().reverse().map(version => {
    const rows = items.filter(item => item.version === version && isInIteration(item));
    return {version, name: `${DEPARTMENT}-${version}`, requirements: rows.length, completed: rows.filter(item => item.category === 'completed').length};
  });
}
