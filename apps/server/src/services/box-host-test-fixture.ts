import { Effect } from 'effect';
import type { Kysely } from 'kysely';

import type { DatabaseSchema } from '../db/types';
import type { BoxHostService, HostCapacity } from './box-host-service';

/** The connector-job calls of a box host fake that expects none. */
export const NO_CONNECTOR_JOBS: Pick<
  BoxHostService,
  'startConnectorJob' | 'sendConnectorMessage' | 'pollConnectorMessages' | 'cancelConnectorJob'
> = {
  startConnectorJob: () => Effect.die(new Error('unexpected startConnectorJob')),
  sendConnectorMessage: () => Effect.die(new Error('unexpected sendConnectorMessage')),
  pollConnectorMessages: () => Effect.die(new Error('unexpected pollConnectorMessages')),
  cancelConnectorJob: () => Effect.die(new Error('unexpected cancelConnectorJob')),
};

/** The snapshot store and export calls of a box host fake that expects none. */
export const NO_STORE_CALLS: Pick<
  BoxHostService,
  'startExport' | 'exportState' | 'downloadExport' | 'removeExport' | 'removeBase'
> = {
  startExport: () => Effect.die(new Error('unexpected startExport')),
  exportState: () => Effect.die(new Error('unexpected exportState')),
  downloadExport: () => Effect.die(new Error('unexpected downloadExport')),
  removeExport: () => Effect.die(new Error('unexpected removeExport')),
  removeBase: () => Effect.die(new Error('unexpected removeBase')),
};

/**
 * Two self-signed box host certificates for tests: public halves only, the keys
 * were discarded. `box_hosts` requires one per row, and the token commits to it.
 */
export const TEST_BOX_HOST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBrzCCAVWgAwIBAgIUZAjY3e7MqmBuNhJjMTGo09lx5ZQwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXbWVya3VyIHRlc3QgYm94IGhvc3QgZmEwIBcNMjYxMTI2MjMz
OTI4WhgPMjEyNjExMDIyMzM5MjhaMCIxIDAeBgNVBAMMF21lcmt1ciB0ZXN0IGJv
eCBob3N0IGZhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEblXWKaberkO610QV
inUg0t0ezod0UwIkXFlg42E1m/ufVVM0KsjZ2HsR4zK4PKF1OWEwbR8BcIQeehBj
lKYeVaNnMGUwHQYDVR0OBBYEFExBDoRQN+jQTY3sFxxo0poLSJYmMB8GA1UdIwQY
MBaAFExBDoRQN+jQTY3sFxxo0poLSJYmMA8GA1UdEwEB/wQFMAMBAf8wEgYDVR0R
BAswCYIHZmEudGVzdDAKBggqhkjOPQQDAgNIADBFAiAguC2subPwt4YVlGvjzDMd
5SVIyd0zvs1cCZAzhBDj+AIhAKP7a10bOegia2SFYr7dG84MlYLrKYN8ogOzCcC3
u2OM
-----END CERTIFICATE-----
`;

export const OTHER_TEST_BOX_HOST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBrzCCAVWgAwIBAgIUflqS89nWRjUxLCH2Ut0V2vRauMQwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXbWVya3VyIHRlc3QgYm94IGhvc3QgZmIwIBcNMjYxMTI2MjMz
OTI4WhgPMjEyNjExMDIyMzM5MjhaMCIxIDAeBgNVBAMMF21lcmt1ciB0ZXN0IGJv
eCBob3N0IGZiMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPds0DKLYCUT1KxXc
Knmgv7QmOm6hNv/C9UMWW2IO5DfupOZ5mN9615kHgHs5Plmd7C4XIWG5dviO4nYl
iRK3HqNnMGUwHQYDVR0OBBYEFPByJaq5oUNqpPvbduoeD1CPwZEyMB8GA1UdIwQY
MBaAFPByJaq5oUNqpPvbduoeD1CPwZEyMA8GA1UdEwEB/wQFMAMBAf8wEgYDVR0R
BAswCYIHZmIudGVzdDAKBggqhkjOPQQDAgNIADBFAiAbGBbnPc3iK/FkEuu/0RwA
lM0fqw6f5Y3Wl3eQR15UbQIhAMpPBTC2S+g9pl0yFE1PTpaI9B+9DQuepc4yLL72
fLfP
-----END CERTIFICATE-----
`;

/** A link key and certificate shaped as `box_hosts` requires; tests here never verify them. */
export const TEST_LINK = {
  link_key: 'A'.repeat(2_091),
  link_key_signature: 'A'.repeat(6_170),
} as const;

/**
 * A host's `/capacity` answer with `freeVcpus` vCPUs unreserved, and memory
 * and disk for as many Mini boxes (2 GiB, and 15 GiB with a 5 GiB snapshot share each).
 */
export function testCapacity(freeVcpus: number): HostCapacity {
  const gib = 1024 ** 3;
  return {
    vcpus: { total: freeVcpus, reserved: 0 },
    memoryBytes: { total: freeVcpus * 2 * gib, reserved: 0 },
    diskBytes: { total: freeVcpus * 20 * gib, reserved: 0 },
  };
}

/** Adds hosts `ids`, each at `https://<id>.test`, in that placement order. */
export async function insertTestBoxHosts(
  db: Kysely<DatabaseSchema>,
  ids: readonly string[] = ['host-a', 'host-b', 'host-c'],
): Promise<void> {
  await db
    .insertInto('box_hosts')
    .values(
      ids.map((id, index) => ({
        id,
        origin: `https://${id}.test`,
        certificate: TEST_BOX_HOST_CERTIFICATE,
        ...TEST_LINK,
        added_at: index,
      })),
    )
    .execute();
}
