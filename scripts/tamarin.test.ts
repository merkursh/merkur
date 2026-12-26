import { describe, expect, test } from 'bun:test';
import { SECURITY_REVIEW_PATHS } from './security-review';
import {
  digestFiles,
  FOLLOWED,
  findings,
  judge,
  type Lemma,
  PINS,
  type ProofRecord,
  parseSummary,
  parseTheory,
  renderReadme,
  type Snapshot,
  sha256,
  shard,
  THEORIES,
  unfollowedCitations,
} from './tamarin';

const SESSION = `theory S begin
/* lemma commented_out:
  "All x. F" */
lemma key_root [reuse]:
  "All x #i. K(x) @ #i ==> F"

// Reachability.
// tamarin-prove: -D=EXEC_MIN
lemma exec_genesis [heuristic=c]:
  exists-trace
  "Ex #i #j. A() @ #i & B() @ #j &
     #i < #j"
end
`;

const REBIND = `theory R begin
#ifdef EXEC_MIN
#else
rule Reveal: [ ] --> [ ]
#endif
lemma key_root:
  "All x #i. K(x) @ #i ==> F"
// a comment naming exists-trace, between lemmas
  lemma chain_secret [use_induction, reuse]:
  "All x #i. K(x) @ #i ==> F"
end
`;

const BOX_LINK = `theory B begin
lemma box_binding:
  "All x #i. K(x) @ #i ==> F"
end
`;

const CONNECTOR = `theory C begin
lemma host_message_secrecy:
  "All x #i. K(x) @ #i ==> F"
end
`;

const RECORD = `theory O begin
lemma nonce_unique:
  "All x #i. K(x) @ #i ==> F"
end
`;

const DELIVERY = `theory D begin
lemma delivery_authenticity:
  "All x #i. K(x) @ #i ==> F"
end
`;

const README = `# Theories

### Session theory: \`merkur_session.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`key_root\` | The root key. | ? | ? | ? |
| \`exec_genesis\` | Genesis completes. | ? | ? | ? |

### Rebind theory: \`merkur_rebind.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`key_root\` | The root key, again. | ? | ? | ? |
| \`chain_secret\` | Chain secrecy. | ? | ? | ? |

### Record theory: \`merkur_record.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`nonce_unique\` | No nonce seals twice. | ? | ? | ? |

### Box-link theory: \`merkur_box_link.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`box_binding\` | The root binds the host's daemon. | ? | ? | ? |

### Connector-channel theory: \`merkur_connector_channel.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`host_message_secrecy\` | The host's messages stay secret. | ? | ? | ? |

### Secret-delivery theory: \`merkur_secret_delivery.spthy\`

| Lemma | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- |
| \`delivery_authenticity\` | The daemon applies only what a delegate sealed. | ? | ? | ? |

## What is modelled

Cites \`packages/merkur-e2e/src/hybrid.rs:460\`, \`session/rebind_flow.rs:975\`,
\`identity_signer.rs:20\` and \`user-authorization.ts:23-27\`.

## What is not modelled

Renewal (\`renewal.rs\`) changes no secret.
`;

const TEXTS = {
  'merkur_session.spthy': SESSION,
  'merkur_rebind.spthy': REBIND,
  'merkur_record.spthy': RECORD,
  'merkur_box_link.spthy': BOX_LINK,
  'merkur_connector_channel.spthy': CONNECTOR,
  'merkur_secret_delivery.spthy': DELIVERY,
};

function code(edited = ''): Map<string, string> {
  return new Map(FOLLOWED.map((file) => [file, `${file}${file === edited ? ' edited' : ''}`]));
}

function recordFor(followed: Map<string, string>): ProofRecord {
  const theories = Object.fromEntries(
    Object.entries(TEXTS).map(([name, text]) => [
      name,
      {
        sha256: sha256(text),
        lemmas: parseTheory(text).lemmas.map((lemma, at) => ({
          ...lemma,
          steps: at + 3,
          seconds: 10 * (at + 1),
        })),
        followed: { sha256: digestFiles(followed, THEORIES.get(name) ?? []), basis: 'proof' },
      },
    ]),
  );
  return { tamarin: PINS.tamarin.version, maude: PINS.maude.version, theories };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const record = recordFor(code());
  return {
    theories: new Map(Object.entries(TEXTS)),
    followed: code(),
    readme: renderReadme(README, record),
    record,
    ...overrides,
  };
}

describe('parseTheory', () => {
  test('reads each lemma, its quantifier and proof model, skipping comments', () => {
    expect(parseTheory(SESSION)).toEqual({
      lemmas: [
        { name: 'key_root', kind: 'all-traces', execMin: false, stored: false },
        { name: 'exec_genesis', kind: 'exists-trace', execMin: true, stored: false },
      ],
      problems: [],
    });
  });

  test('finds an indented lemma and ignores a quantifier named in a comment', () => {
    expect(parseTheory(REBIND)).toEqual({
      lemmas: [
        { name: 'key_root', kind: 'all-traces', execMin: false, stored: false },
        { name: 'chain_secret', kind: 'all-traces', execMin: false, stored: false },
      ],
      problems: [],
    });
  });

  test('refuses a sub-model proof of an all-traces lemma and a detached marker', () => {
    const allTraces = SESSION.replace(
      '// tamarin-prove: -D=EXEC_MIN\nlemma exec_genesis',
      'lemma exec_genesis',
    ).replace('lemma key_root', '// tamarin-prove: -D=EXEC_MIN\nlemma key_root');
    expect(parseTheory(allTraces).problems).toEqual([
      'key_root: -D=EXEC_MIN proves only an exists-trace witness',
    ]);
    const detached = SESSION.replace(
      '-D=EXEC_MIN\nlemma exec_genesis',
      '-D=EXEC_MIN\n\nlemma exec_genesis',
    );
    expect(parseTheory(detached).problems).toEqual([
      'line 8: the marker must sit directly above a lemma',
    ]);
  });

  test('allows only an EXEC_MIN branch that removes rules', () => {
    const adds = REBIND.replace('#ifdef EXEC_MIN\n', '#ifdef EXEC_MIN\nrule Extra: [ ] --> [ ]\n');
    expect(parseTheory(adds).problems).toEqual([
      'line 3: an #ifdef EXEC_MIN branch must be empty, so EXEC_MIN only removes',
    ]);
    expect(parseTheory(REBIND.replace('#ifdef EXEC_MIN', '#ifdef OTHER')).problems).toHaveLength(3);
    expect(parseTheory(`#include "x.spthy"\n${SESSION}`).problems).toEqual([
      'line 1: only an unnested #ifdef EXEC_MIN / #else / #endif is allowed',
    ]);
  });
});

describe('stored proofs', () => {
  test('a proof right after the formula is stored; the next lemma or rule is not one', () => {
    const theory = `${SESSION.replace(
      '     #i < #j"\n',
      '     #i < #j"\nsimplify\nsolve( A( ) @ #i )\n  case R\n  SOLVED // trace found\nqed\n',
    )}`;
    expect(parseTheory(theory).lemmas.map((lemma) => [lemma.name, lemma.stored])).toEqual([
      ['key_root', false],
      ['exec_genesis', true],
    ]);
    const oneLine =
      'theory T begin\nlemma a:\n  "All x. F"\ninduction\n  case empty\n  by sorry\nqed\nend\n';
    expect(parseTheory(oneLine).lemmas).toEqual([
      { name: 'a', kind: 'all-traces', execMin: false, stored: true },
    ]);
  });
});

describe('digestFiles', () => {
  test('is independent of insertion order and changes with any byte', () => {
    const forward = code();
    const backward = new Map([...forward].reverse());
    expect(digestFiles(backward, FOLLOWED)).toBe(digestFiles(forward, FOLLOWED));
    expect(digestFiles(code(FOLLOWED[0]), FOLLOWED)).not.toBe(digestFiles(forward, FOLLOWED));
  });
});

describe('judge', () => {
  const lemmas: Lemma[] = parseTheory(SESSION).lemmas;
  const [keyRoot] = lemmas;
  const ok = '/* All wellformedness checks were successful. */';
  const summary = (first: string) =>
    `${ok}\n  key_root (all-traces): ${first}\n  exec_genesis (exists-trace): analysis incomplete (1 steps)\n`;

  test('takes the steps of a verified lemma', () => {
    expect(keyRoot && judge(summary('verified (12 steps)'), keyRoot, lemmas)).toEqual({
      verified: true,
      steps: 12,
    });
    expect(parseSummary(summary('verified (12 steps)'))).toHaveLength(2);
  });

  test('refuses a failed wellformedness check, another lemma list, and no proof', () => {
    if (keyRoot === undefined) throw new Error('no lemma');
    expect(judge(summary('verified (3 steps)').replace(ok, ''), keyRoot, lemmas)).toEqual({
      verified: false,
      reason: 'wellformedness checks did not all succeed',
    });
    expect(judge(`${ok}\n  key_root (all-traces): verified (3 steps)\n`, keyRoot, lemmas)).toEqual({
      verified: false,
      reason: 'Tamarin lists the lemmas as key_root:all-traces',
    });
    expect(judge(summary('analysis incomplete (9 steps)'), keyRoot, lemmas)).toEqual({
      verified: false,
      reason: 'analysis incomplete (9 steps)',
    });
    expect(judge(summary('falsified - found trace (9 steps)'), keyRoot, lemmas)).toEqual({
      verified: false,
      reason: 'falsified - found trace (9 steps)',
    });
  });
});

describe('renderReadme', () => {
  test('writes kind, verdict and time into each theory table, keeping the prose', () => {
    const out = renderReadme(README, recordFor(code()));
    expect(out).toContain(
      '| `exec_genesis` | Genesis completes. | exists-trace, `EXEC_MIN` | verified (4 steps) | 20 s |',
    );
    expect(out).toContain(
      '| `chain_secret` | Chain secrecy. | all-traces | verified (4 steps) | 20 s |',
    );
    expect(out).toContain(
      '| `key_root` | The root key, again. | all-traces | verified (3 steps) |',
    );
  });

  test('refuses a lemma without a row', () => {
    expect(() =>
      renderReadme(README.replace(/^\| `chain_secret`.*\n/m, ''), recordFor(code())),
    ).toThrow('has no row for chain_secret');
  });
});

describe('findings', () => {
  test('a proved, confirmed and rendered snapshot has none', () => {
    expect(findings(snapshot())).toEqual([]);
  });

  test('a theory edited after its proof is refused', () => {
    const theories = new Map(Object.entries({ ...TEXTS, 'merkur_session.spthy': `${SESSION} ` }));
    expect(findings(snapshot({ theories }))).toEqual([
      'tools/tamarin/merkur_session.spthy differs from the theory proved: run `bun run tamarin:prove`',
    ]);
  });

  test('followed code changed without a proof or confirmation names the theory it breaks', () => {
    const rebindOnly = 'packages/merkur-e2e/src/rebind_keeper.rs';
    const [problem] = findings(snapshot({ followed: code(rebindOnly) }));
    expect(problem).toStartWith('The code merkur_rebind.spthy models changed');
    expect(findings(snapshot({ followed: code(rebindOnly) }), false)).toEqual([]);
    const shared = 'docs/session-wire-spec.md';
    expect(findings(snapshot({ followed: code(shared) }))[0]).toStartWith(
      'The code merkur_session.spthy and merkur_rebind.spthy and merkur_record.spthy models changed',
    );
    const boxOnly = 'packages/merkur-authorization/src/link.rs';
    expect(findings(snapshot({ followed: code(boxOnly) }))[0]).toStartWith(
      'The code merkur_box_link.spthy models changed',
    );
    const connectorOnly = 'apps/web/src/app/connections.ts';
    expect(findings(snapshot({ followed: code(connectorOnly) }))[0]).toStartWith(
      'The code merkur_connector_channel.spthy models changed',
    );
    const deliveryOnly = 'apps/daemon/src/services/daemon-secrets.ts';
    expect(findings(snapshot({ followed: code(deliveryOnly) }))[0]).toStartWith(
      'The code merkur_secret_delivery.spthy models changed',
    );
  });

  test('an unlisted theory, an unfollowed citation and stale cells are refused', () => {
    const base = snapshot();
    const extra = new Map([...base.theories, ['merkur_new.spthy', SESSION]]);
    expect(findings({ ...base, theories: extra })[0]).toContain('merkur_new.spthy');
    const modelled = '## What is not modelled';
    const cite = (text: string) => base.readme.replace(modelled, `${text}\n\n${modelled}`);
    expect(
      findings({ ...base, readme: cite('`packages/merkur-client/src/transport.rs:10`') })[0],
    ).toContain('packages/merkur-client/src/transport.rs');
    // A bare name resolves by file name; a path needs a whole-segment match.
    expect(findings({ ...base, readme: cite('`transport.rs:10`') })[0]).toContain('transport.rs');
    expect(findings({ ...base, readme: cite('`ee/src/hybrid.rs:1`') })[0]).toContain(
      'ee/src/hybrid.rs',
    );
    expect(findings({ ...base, readme: base.readme.replace('20 s', '21 s') })).toHaveLength(1);
  });

  test('a missing record and another prover version are refused', () => {
    const base = snapshot();
    expect(findings({ ...base, record: null })).toEqual([
      'tools/tamarin/proofs.json is missing: run `bun run tamarin:prove`',
    ]);
    const record = base.record ?? recordFor(code());
    expect(findings({ ...base, record: { ...record, tamarin: '1.10.0' } })[0]).toContain(
      'not the pinned',
    );
  });
});

describe('unfollowedCitations', () => {
  test('matches a cited path by its followed suffix', () => {
    expect(unfollowedCitations(README)).toEqual([]);
  });
});

describe('shard', () => {
  test('puts each lemma in one share, heaviest first onto the lightest', () => {
    const tasks = [
      { key: 'a', weight: 500 },
      { key: 'b', weight: 400 },
      { key: 'c', weight: 300 },
      { key: 'd', weight: 200 },
      { key: 'e', weight: 0 },
    ];
    expect([...shard(tasks, 2)]).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 1],
      ['d', 0],
      ['e', 0],
    ]);
    expect(shard(tasks, 2)).toEqual(shard([...tasks].reverse(), 2));
  });
});

describe('coverage', () => {
  test('every followed file and the gate itself need a security review', () => {
    const reviewed = (file: string) =>
      SECURITY_REVIEW_PATHS.some((entry) => file === entry || file.startsWith(`${entry}/`));
    expect([...FOLLOWED, 'scripts/tamarin.ts'].filter((file) => !reviewed(file))).toEqual([]);
  });
});
