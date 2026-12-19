// libsignal dumps whole session objects to the console on every key change. Hide that noise (errors stay visible).
const noise = ['Closing session', 'Closing open session', 'Opening session', 'Removing old closed session', 'Migrating session', 'Session already closed', 'Session already open'];
for (const k of ['log', 'info', 'warn', 'debug']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => {
    if (typeof a[0] === 'string' && noise.some((n) => a[0].startsWith(n))) return;
    orig(...a);
  };
}
