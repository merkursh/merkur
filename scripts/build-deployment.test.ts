import { expect, test } from 'bun:test';

import { deploymentInputs } from './build-deployment';

const BASE = {
  MERKUR_BUILD_COMMIT: 'a'.repeat(40),
  MERKUR_RELEASE: 'v1.2.3',
  MERKUR_RELEASE_MLDSA87_PUBLIC_KEY: Buffer.alloc(2_592, 1).toString('base64url'),
  VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY: Buffer.alloc(32, 2).toString('base64url'),
  MERKUR_VOICE_MODEL_DIR: '/models',
};

test('the box-host authority pin is absent, or a canonical 2,592-byte ML-DSA-87 key', () => {
  expect(deploymentInputs(BASE).boxHostAuthorityPin).toBe('');
  const pin = Buffer.alloc(2_592, 3).toString('base64url');
  expect(
    deploymentInputs({ ...BASE, VITE_MERKUR_BOX_HOST_AUTHORITY_KEY: pin }).boxHostAuthorityPin,
  ).toBe(pin);
  for (const refused of [
    // A box host's own ML-KEM-1024 key is no authority.
    Buffer.alloc(1_568, 3).toString('base64url'),
    `${pin}=`,
    pin.slice(0, -4),
  ]) {
    expect(() =>
      deploymentInputs({ ...BASE, VITE_MERKUR_BOX_HOST_AUTHORITY_KEY: refused }),
    ).toThrow('VITE_MERKUR_BOX_HOST_AUTHORITY_KEY');
  }
});
