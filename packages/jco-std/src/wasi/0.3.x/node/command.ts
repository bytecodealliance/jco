/** Adapt a Node entry function to the async run method of wasi:cli/run@0.3.0. */
export function createCommand(main: () => void | Promise<void>) {
  return {
    async run(): Promise<void> {
      await main();
    },
  };
}
