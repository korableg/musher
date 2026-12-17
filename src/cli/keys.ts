/**
 * The keys of the terminal UI: the Ctrl letters the inputs answer to, and the parts that name them in the hints
 * (`Клавиша — действие`, in priority order; the bottom rule, `inputs.tsx`'s `keyRule`, shows as many as fit). Plain
 * data, no React: the `Dispatcher` makes the input line's keys of them, a form's prompts theirs.
 */

// with Ctrl the layout doesn't matter: the terminal sends the control code
export const MESSAGE_KEY = 't'; // Ctrl+T: a message to the agents (not Ctrl+M: most terminals send it as Enter)
export const SKIP_KEY = 's'; // Ctrl+S, twice: the step at work passed by
export const EDITOR_KEY = 'o'; // Ctrl+O: the current worktree in the editor of musher.yaml
export const THINKING_KEY = 'r'; // Ctrl+R: the agents' thinking shown or hidden
export const PASTE_KEY = 'v'; // Ctrl+V: the clipboard attached (Cmd+V stays the terminal's paste of text)

/** `Ctrl+V — вложить` when the input attaches: the part to add to its keys. */
export function pasteKey(attaches: boolean): string[] {
  return attaches ? ['Ctrl+V — вложить'] : [];
}

/** `Ctrl+O — редактор` when there is a worktree to open: the part to add to the keys. */
export function editorKey(editor: boolean): string[] {
  return editor ? ['Ctrl+O — редактор'] : [];
}

/**
 * A line editor's keys (`LineEdit`, a message being typed): `enter` — what Enter does; `after` — the parts right after
 * it, the way out first (none: no way out); then Shift+Enter, then Ctrl+V when the input attaches.
 */
export function lineKeys(enter: string, after: readonly string[], attaches: boolean): string[] {
  return [enter, ...after, 'Shift+Enter — новая строка', ...pasteKey(attaches)];
}
