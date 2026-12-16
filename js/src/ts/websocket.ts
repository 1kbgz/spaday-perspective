import perspective from "@perspective-dev/client";

type Client = Awaited<ReturnType<typeof perspective.make_client>>;
type Connection = { socket: WebSocket; closed?: SocketClosed };

export class SocketClosed extends Error {
  constructor(readonly code: number) {
    super(`WebSocket closed ${code}`);
  }
}

// Open before allocating a named client: Perspective reserves the name even
// when the handshake fails. Retain a close during WASM or listener setup.
function open(url: string): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.onclose = (event) => reject(new SocketClosed(event.code));
    socket.onopen = () => {
      const connection: Connection = { socket };
      socket.onclose = (event) => {
        connection.closed = new SocketClosed(event.code);
      };
      resolve(connection);
    };
  });
}

export async function connect(
  url: string,
  name: string,
  lost: (error: unknown, reconnect: () => Promise<Client>) => void,
) {
  let connection = await open(url);
  const client = await perspective
    .make_client(
      async (bytes) => {
        const { socket } = connection;
        if (socket.readyState !== WebSocket.OPEN)
          throw new Error("WebSocket is disconnected");
        socket.send(bytes.slice());
      },
      () => connection.socket.close(),
      { name },
    )
    .catch((error) => {
      connection.socket.close();
      throw error;
    });

  function listen() {
    const { socket } = connection;
    socket.onmessage = (event) => client.handle_response(event.data);
    socket.onclose = (event) => {
      connection.closed = new SocketClosed(event.code);
      return client.handle_error(connection.closed.message, reconnect);
    };
  }

  let pending: Promise<void> | undefined;
  function reconnect(): Promise<void> {
    if (connection.socket.readyState === WebSocket.OPEN)
      return Promise.resolve();
    return (pending ??= open(url)
      .then((next) => {
        connection = next;
        listen();
      })
      .finally(() => {
        pending = undefined;
      }));
  }

  // Perspective passes errors through WASM as strings. Keep the close code
  // and use its reconnect callback to reset the existing client's handshake.
  await client.on_error((error: unknown, resume: () => Promise<void>) => {
    lost(connection.closed ?? error, async () => {
      await resume();
      return client;
    });
  });
  listen();
  if (connection.closed) {
    await client.handle_error(connection.closed.message, reconnect);
    throw connection.closed;
  }
  return client;
}
