# Build a live market workspace

In this tutorial, you will serve a named Perspective table and display it in a spaday component tree.

## Install the packages

```bash
pip install "spaday-perspective[examples]"
```

## Create the server and table

Save this as `market_app.py`:

```python
import uvicorn
from spaday.backends.starlette import serve
from spaday_perspective import PerspectiveServer, PerspectiveViewer

server = PerspectiveServer()
trades = server.table(
    [
        {"symbol": "AAPL", "quantity": 100, "price": 211.10},
        {"symbol": "MSFT", "quantity": 75, "price": 503.02},
    ],
    name="trades",
)
```

`server.route()` serves the tables on `/perspective`. Keep the native `trades` table to update its rows.

## Add the panel

Continue in the same file:

```python
# Perspective's whole-element config: a regular-layout tree plus per-panel viewer configs
layout = {
    "layout": {"type": "tab-layout", "tabs": ["market"]},
    "panels": {
        "market": {
            "table": "trades",
            "plugin": "Datagrid",
            "columns": ["symbol", "quantity", "price"],
        }
    },
}

panel = PerspectiveViewer(
    tables=[server["trades"]],
    workspace=layout,
    theme="light",
).style(display="block", height="32rem")

app = serve(
    panel,
    packages=["perspective"],
    routes=[server.route()],
)

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)
```

Run `python market_app.py`, then open `http://127.0.0.1:8000`. You should see both rows in a Perspective
datagrid.

You now have a live Perspective table and a serializable workspace configuration. Continue with
[Stream data and change layouts](how-to.md), or run the polished [complete market example](../../spaday_perspective/example.py).
