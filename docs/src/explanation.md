# Why Perspective uses its own data connection

Perspective is a columnar analytics engine, not a conventional DOM table. Its websocket protocol moves
table updates into a browser worker and supports views, aggregations, and incremental computation without
serializing the full dataset through the component tree.

`spaday-perspective` therefore separates two kinds of state:

- bulk rows travel through Perspective's native websocket;
- connection URL and saved workspace layout remain ordinary serializable component properties.

This boundary keeps Python authoring declarative while preserving Perspective's high-performance data
path. A spaday store or transports model can still carry compact application state, such as the selected
layout preset or summary metrics.

Sending every row through spaday would duplicate storage and serialization work before Perspective could
process the same data again. Keeping the native connection also means existing Perspective server code can be
used unchanged. The wrapper only adapts lifecycle and workspace configuration to spaday, and forwards Perspective's own methods by name; the look of a panel comes from the page's CSS.

The standalone Pyodide example has no Python server to connect to. The page creates the same named table in a Perspective worker of its own, hands that worker to the panel's `load()`, transfers initial rows from Python once, and sends incremental rows directly to that worker. This preserves Perspective's columnar execution model without emulating a websocket server in the page.
