// What the home's terminal shows (components/session-terminal.tsx): the quickstart's own commands, and what `sbx`
// prints for them. Moved here from the brand kit (`home/showcase/sandbox/sample.ts`, @spunto/brand-kit 0.17.0) with
// the home, on 2026-12-09.
//
// From spuntodotnet/sandbox @ ac4a9b8 — the commands are the quickstart's (the « Quickstart » page of the docs, Spunto CMS « Doc Sandbox », on
// docs/site @ f0639c5: a box, a counter left running in it, pause, resume, fork); every output line is what
// src/cli/main.ts writes for that command (`run`: « making a sandbox of … » on a terminal's stderr, then « <name>
// running (<size>, <took>) » and the `sbx shell` hint; `pause`/`resume`: « <name> <state> in <took> », « — memory
// kept » after a pause; `ls`: its table; `fork`: « <copy> running, a copy of <source> (<source> paused <ms>, copy
// ready in <took>) »), its `ms()` formatting included (under a second in ms, else in s with one decimal). The
// durations are the ones measured on a GCP n2-standard-8 with nested virtualization
// (the « Benchmarks » page; the quickstart's 819 / 336 ms), and the screen plays each output after that
// long. The counter's values are an example: it ticks ten times a second, so they are what a person typing at that
// pace would read. The CLI only speaks English.

/** A line as the CLI writes it: `b` in bold (a box's name), then `text`, then `d` dimmed (`dim: true`: all of it). */
export type TermLine = { b?: string; text?: string; d?: string; dim?: boolean };

export type TermStep = {
  /** The command typed — printed as is after the prompt. */
  cmd: string;
  /** Before the first output line (ms): how long the command takes, as measured. */
  takes: number;
  out: TermLine[];
  /** Lines printed at once, before `takes` (a terminal's stderr while the command runs). */
  now?: TermLine[];
};

export const PROMPT = 'you@your-machine:~$';
export const TITLE = 'you@your-machine: ~';
/** Where the durations were measured, after the caption's words (lib/home.ts, `session.measured`). */
export const MEASURED_ON = 'GCP n2-standard-8';

const COUNTER = `sbx exec hello -- sh -c 'nohup sh -c "i=0; while :; do i=\\$((i+1)); echo \\$i > /tmp/n; sleep 0.1; done" >/dev/null 2>&1 &'`;

export const STEPS: TermStep[] = [
  {
    cmd: 'sbx run ubuntu:24.04 --name hello',
    now: [{ text: 'making a sandbox of ubuntu:24.04…', dim: true }],
    takes: 2500,
    out: [{ b: 'hello', text: ' running ', d: '(small, 2.5 s)' }, { text: '  sbx shell hello' }],
  },
  { cmd: COUNTER, takes: 400, out: [] },
  { cmd: 'sbx exec hello -- cat /tmp/n', takes: 400, out: [{ text: '37' }] },
  { cmd: 'sbx pause hello', takes: 819, out: [{ b: 'hello', text: ' paused ', d: 'in 819 ms — memory kept' }] },
  {
    cmd: 'sbx ls',
    takes: 120,
    out: [
      { text: 'NAME   ID          STATE   SIZE   IMAGE         AGE', dim: true },
      { text: 'hello  k3x9q2m7ab  paused  small  ubuntu:24.04  40s' },
    ],
  },
  { cmd: 'sbx resume hello', takes: 336, out: [{ b: 'hello', text: ' running ', d: 'in 336 ms' }] },
  { cmd: 'sbx exec hello -- cat /tmp/n', takes: 400, out: [{ text: '51' }] },
  {
    cmd: 'sbx fork hello --name hello-2',
    takes: 1200,
    out: [{ b: 'hello-2', text: ' running, a copy of hello ', d: '(hello paused 63 ms, copy ready in 1.2 s)' }],
  },
  { cmd: 'sbx exec hello-2 -- cat /tmp/n', takes: 400, out: [{ text: '66' }] },
];
