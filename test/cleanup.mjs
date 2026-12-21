// Node 22 runs test.after hooks in registration order. Close clients and
// databases before removing their directories, which Windows keeps locked.
const stacks = new WeakMap();
export function defer(t, release) {
  let stack = stacks.get(t);
  if (!stack) {
    stack = [];
    stacks.set(t, stack);
    t.after(async () => {
      stacks.delete(t);
      const failures = [];
      while (stack.length) {
        try {
          await stack.pop()();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, "Fixture cleanup failed");
    });
  }
  stack.push(release);
}
