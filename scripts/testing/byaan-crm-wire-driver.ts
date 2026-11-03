import { readFileSync } from 'node:fs';
import { buildByaanCrmRequest, parseByaanCrmReceipt } from '../../server/integrations/byaan-crm-contract';

// Offline driver for the real client serializer and receipt parser. No .env, DB or network.
// Input must be synthetic test data. Never print validator diagnostics or signing material.
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.operation === 'request') {
    const request = buildByaanCrmRequest(input.input);
    process.stdout.write(JSON.stringify({ method: request.method, url: request.url, body: request.body.toString('utf8'), headers: request.headers }));
  } else if (input.operation === 'receipt') {
    process.stdout.write(JSON.stringify(parseByaanCrmReceipt(input.receipt, input.eventId)));
  } else throw new Error('invalid_operation');
} catch {
  process.stderr.write('byaan_crm_wire_driver_rejected\n');
  process.exitCode = 1;
}
