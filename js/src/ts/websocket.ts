import perspective from "@perspective-dev/client";

// perspective.websocket() allocates a named client before the handshake and
// rejects without returning it on refusal. A retry then fails with "Duplicate
// name". Open first and use Perspective's public transport API for the client.
function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => resolve(socket);
    socket.onclose = (event) =>
      reject(new Error(`WebSocket closed ${event.code}`));
  });
}

export async function connect(url: string, name: string) {
  let socket = await open(url);
  const client = await perspective
    .make_client(
      async (bytes) => {
        if (socket.readyState !== WebSocket.OPEN)
          throw new Error("WebSocket is disconnected");
        socket.send(bytes.slice());
      },
      () => socket.close(),
      { name },
    )
    .catch((error) => {
      socket.close();
      throw error;
    });

  function listen() {
    socket.onmessage = (event) => client.handle_response(event.data);
    socket.onclose = (event) =>
      client.handle_error(`WebSocket closed ${event.code}`, reconnect);
  }

  let pending: Promise<void> | undefined;
  function reconnect(): Promise<void> {
    if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return (pending ??= open(url)
      .then((next) => {
        socket = next;
        listen();
      })
      .finally(() => {
        pending = undefined;
      }));
  }
  listen();
  return client;
}
