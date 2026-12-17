# Writing a scenario

[Русский](GUIDE.md) · [Musher](README.en.md)

In [Hello](examples/hello/scenario.ts), an agent writes a note and you decide whether to
approve it or request a rewrite. We'll add a `measure` step to
show the length of the note before you make that decision.

```text
write → measure → approve
  ↑                  │
  └────── redo ──────┘
```

Choose `redo` to see the revised note and its new length.
Choose `approve` to finish the run or `abort` to stop it.

View this guide as slides with `mdp -f -c GUIDE.en.md`.

---

## Copy the example

Run these commands from the root of your Musher clone.
Make sure the `my-scenario` directory doesn't exist yet.

```sh
bun install --frozen-lockfile
cp -R examples/hello my-scenario
```

Run all commands from the project root.
You'll only need to edit `my-scenario/scenario.ts`.

- In [musher.yaml](examples/hello/musher.yaml), `scenario.command` starts the scenario
  with `bun scenario.ts`.
- `agents/writer.md` defines the writer's role and tools.
- `musher.dry-run.yaml` provides sample responses for dry runs.
- `gen/` contains the code generated from Protobuf to talk to Musher.

---

## Add a handler

Find [HANDLERS](examples/hello/scenario.ts#L139-L181) in `my-scenario/scenario.ts`.
Insert the new method inside that object just before `approve`.

```ts
measure(_input, data, visit) {
  const size = Array.from(data.note).length;
  const text = 'Length: ' + size;
  visit.do({ case: 'say', value: { text } });
  return { outcome: 'done', data };
},
```

The `input` parameter holds the task and repository path.
This step doesn't use them, so we call the parameter `_input`.

Read the note from `data` and use `visit.do` to ask Musher to
display its length. Return the unchanged state and set `outcome`
to `done` so the graph can select the next step.

---

## Connect the step to the graph

Set the transitions in [ROUTES](examples/hello/scenario.ts#L80-L95). Replace only the `write` entry
with these two entries. Leave `approve` unchanged.

```ts
write: { done: { goto: 'measure' } },
measure: { done: { goto: 'approve' } },
```

In `NODES`, replace the `write` entry in the same way. This list
describes the graph shown by `musher nodes` and `musher flows`.

```ts
{ id: 'write', routes: ['→ measure'] },
{ id: 'measure', routes: ['→ approve'] },
```

In `STAGES`, insert a new stage between the two existing ones.
This list controls how the terminal displays progress.

```ts
{ name: 'Length', nodes: ['measure'] },
```

---

## Calling an agent

That's all the editing you need. Here's how `measure` gets the note.
The [write handler](examples/hello/scenario.ts#L124-L149) uses `WRITER` to select the model and load
the role and tools from [writer.md](examples/hello/agents/writer.md). The `writePrompt` function
builds the prompt from the task and review comments.

```ts
const call = {
  agent: WRITER, label: 'write',
  prompt: writePrompt(input, data), outputSchema: NOTE
};
const result = visit.do({ case: 'agents', value: { calls: [call] } });
```

The strict JSON Schema in `NOTE` requires a string field named `text`
and disallows other fields. After checking the result, `write`
reads `written.answer?.text` and returns the note in `data.note`
for the next step.

---

## Getting a decision through a form

The `approve` handler shows the note and offers three choices.
It sends the form to Musher with the `ask` action.

```ts
const decision = visit.do({ case: 'ask', value: form });
```

After checking that `decision.case` is `ask`, the handler reads
`decision.value.choice` and returns the choice in `outcome`.
The rules in `ROUTES` determine what happens next.

- `approve` ends the run with status `DONE`.
- `redo` sends the task back to `write`. If you left a comment,
  the handler adds it to `data.remarks` and `writePrompt` includes
  it in the next prompt.
- `abort` stops the run with status `STOPPED`.

---

## Resuming an interrupted step

Use `Data` to store what later steps will need. In Hello, that
includes the format version, the current note and review comments.

```ts
interface Data {
  format: 1;
  note: string;
  remarks: string[];
}
```

At each transition, the scenario saves the state in `checkpoint.data`
and the position of the next step in `checkpoint.next`.

When a step runs again, its handler starts from the beginning.
Given the same data and results, call `visit.do` with the same
actions in the same order. Musher can then reuse saved agent
and form responses. Commands sent through `exec` may run again.

---

## Writing a scenario in another language

Hello already implements the [gRPC protocol](proto/musher/scenario/v1/scenario.proto). Objects like `HANDLERS`
and `ROUTES` belong to the example. You can choose how to represent
the graph and its handlers in your own scenario.

Implement `ScenarioService` on the Unix socket specified by
`MUSHER_SCENARIO_SOCKET`. Return the graph description from `Describe`.
Use this message order on the bidirectional `Run` stream.

1. Receive `Open` and send the environment settings in `runtime`.
2. Send an initial `checkpoint` only for a new run. On resume,
   `Open.resume` already contains the position and data.
3. For each action, send `action` and wait for `result`.
4. At the end of each step, send a `checkpoint` with data and status.
   To continue, set the status to `NEXT` and the position in `next`.
   To end the run, use `DONE` or `STOPPED`.

---

## Check your scenario

From the project root, check the configuration, inspect the graph
and start a dry run.

```sh
bin/musher doctor --scenario --config my-scenario
bin/musher nodes --config my-scenario
bin/musher run --config my-scenario --dry-run "Note"
```

Check that `measure` appears between `write` and `approve`.
The form is in Russian.

1. After `Length: 22`, choose option 2 to request a rewrite
   and leave a comment.
2. After `Length: 16`, choose option 1 to approve the note.

Both notes come from [musher.dry-run.yaml](examples/hello/musher.dry-run.yaml). This check works
without a VM or access to a model API.
