# Small display updates: harness

`REPORT.md` holds the result, `BURSTS.md` that of sending fewer screens at the start of a burst, and `CODEC.md` that of
the coder that now prices what a screen holds. This directory holds what produced it.

- `harness/record.py`, `harness/screens.py`, `harness/record-all.sh`: record real programs under a
  PTY, with the time and bytes of every key. Output is `MZPTY1`; keys are `MZKEY1`, the same shape.
- `harness/record-more.sh`: record the second training set and the held-out set; monitors go to a
  directory outside the repository.
- `harness/mosh.py`, `harness/mosh-all.sh`: replay a recording through stock Mosh 1.4.0 behind a
  delaying, dropping UDP proxy that counts payload bytes.
- `harness/replay.sh`: replay the recordings through the dataplane's simulator, one arm at a time.
- `harness/apart.py`, `harness/apart_table.py`: the same screens through both, far enough apart that
  neither skips one, and the bytes per screen.
- `harness/matrix.sh`: every arm on every recording, delay, loss rate and seed of the report.
- `harness/bursts.py`: two sets of heavy or burst-tail runs side by side, from `results/bursts/`.
- `harness/tables.py`: the report's tables, from `results/`.
- `harness/mosh-echo.py`: the delay of each key through Mosh, under loss and across a cut.
- `wire/`: the packets both programs put on the wire, and what was done about them.
- `recordings/`: what is measured. `training/`: a separate set that priors are trained on.
  `heldout/`: other programs, never trained on, by which a trained prior is chosen.
- `results/`: one JSON object per run.

The recordings of btop, htop, top and glances are used but not kept here: a monitor draws the
machine it runs on.
