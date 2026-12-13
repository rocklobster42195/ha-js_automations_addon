// A port the system reports as free. Picking a random number is not enough: Windows reserves whole port
// ranges (netsh int ipv4 show excludedportrange), listening there fails and a test would wait forever.
// Synchronous on purpose: the MCP port is read when its module loads.
const { execFileSync } = require('node:child_process');

const probe =
  "const s = require('node:net').createServer(); s.listen(0, () => { process.stdout.write(String(s.address().port)); s.close(); });";

module.exports = () => Number(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8' }));
