/** Shared local-only target policy for the PostgreSQL gate and scratch helper. */
const { readFileSync } = require('node:fs');
const os = require('node:os');

const TEST_DATABASE = 'childbex_test';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1)$/;

const wslGateway = () => {
  if (!/microsoft/i.test(os.release())) return undefined;
  const row = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .find(
      (fields) => fields[1] === '00000000' && /^[0-9a-f]{8}$/i.test(fields[2])
    );
  if (!row) throw Error('Cannot determine the WSL gateway');
  return row[2]
    .match(/../g)
    .reverse()
    .map((byte) => parseInt(byte, 16))
    .join('.');
};

const approvedHost = (gateway = wslGateway()) => {
  if (gateway && process.env.CHILDBEX_TEST_WSL_HOST !== gateway)
    throw Error('CHILDBEX_TEST_WSL_HOST must match the current WSL gateway.');
  return gateway;
};

const checkDatabaseUrl = (value, gateway = approvedHost()) => {
  if (!value) return ['TEST_DATABASE_URL is not set.'];
  let url;
  try {
    url = new URL(value);
  } catch {
    return ['TEST_DATABASE_URL is not a valid URL.'];
  }
  const problems = [];
  if (!/^postgres(ql)?:$/.test(url.protocol))
    problems.push('TEST_DATABASE_URL must use postgres://.');
  if (url.pathname !== `/${TEST_DATABASE}`)
    problems.push(
      `TEST_DATABASE_URL must name the database "${TEST_DATABASE}".`
    );
  if (!LOCAL_HOSTS.has(url.hostname) && url.hostname !== gateway)
    problems.push('TEST_DATABASE_URL must point at the local server.');
  if (url.port && url.port !== '5432')
    problems.push('TEST_DATABASE_URL must use port 5432 (DB_* has no port).');
  if (value.includes('?'))
    problems.push('TEST_DATABASE_URL must not have query parameters.');
  if (value.includes('#'))
    problems.push('TEST_DATABASE_URL must not have a fragment.');
  return problems;
};

const effectiveUrl = (value, gateway = approvedHost()) => {
  const problems = checkDatabaseUrl(value, gateway);
  if (problems.length) throw Error(problems.join(' '));
  const url = new URL(value);
  if (gateway && LOCAL_HOSTS.has(url.hostname)) url.hostname = gateway;
  return url.href;
};

const checkConnection = (
  { database, address, port },
  gateway = approvedHost()
) => {
  const problems = [];
  if (database !== TEST_DATABASE)
    problems.push(
      `Connected to database "${database}", not "${TEST_DATABASE}".`
    );
  if (!(gateway ? address === gateway : LOOPBACK.test(address ?? '')))
    problems.push(
      `Connected to server address ${
        address ?? '(socket)'
      }, not the approved host.`
    );
  if (Number(port) !== 5432)
    problems.push(`Connected to server port ${port}, not 5432.`);
  return problems;
};

module.exports = {
  TEST_DATABASE,
  wslGateway,
  approvedHost,
  checkDatabaseUrl,
  effectiveUrl,
  checkConnection,
};
