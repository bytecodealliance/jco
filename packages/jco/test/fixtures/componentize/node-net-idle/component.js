import net from "node:net";

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));

// Every socket shares one component, so one blocking read or accept would stop all of them.
export const run = {
    async run() {
        const server = net.createServer((socket) => socket.on("data", (chunk) => socket.write(chunk)));
        server.listen(0, "127.0.0.1");
        const { port } = server.address();

        const idle = net.connect(port, "127.0.0.1");
        await once(idle, "connect");
        const client = net.connect(port, "127.0.0.1").setEncoding("utf8");
        await once(client, "connect");
        // Give the client's first read a chance to run before its first write.
        await Promise.resolve();
        for (const message of ["first", "second"]) {
            const reply = once(client, "data");
            client.write(message);
            if ((await reply) !== message) {
                throw new Error(`Unexpected reply to ${message}`);
            }
        }
        idle.destroy();
        client.destroy();
        server.close();
    },
};
