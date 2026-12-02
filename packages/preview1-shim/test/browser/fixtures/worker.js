/** Run `test/fixtures/worker.js` in a dedicated worker and resolve with its one message. */
export default function run() {
    return new Promise((resolve, reject) => {
        const worker = new Worker('./test/fixtures/worker.js', { type: 'module' });
        worker.onmessage = ({ data }) => {
            worker.terminate();
            resolve(data);
        };
        worker.onerror = ({ message }) => {
            worker.terminate();
            reject(new Error(message));
        };
    });
}
