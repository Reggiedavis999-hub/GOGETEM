"""Run the Booth on your own computer: python serve.py  (then open http://localhost:8080)"""
import functools
import http.server
import pathlib
import webbrowser

folder = pathlib.Path(__file__).resolve().parent
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(folder))
http.server.SimpleHTTPRequestHandler.extensions_map.update({'.js': 'text/javascript', '.webmanifest': 'application/manifest+json'})
with http.server.ThreadingHTTPServer(('127.0.0.1', 8080), handler) as server:
    print('GOGETEM Booth running at http://localhost:8080  (Ctrl+C to quit)')
    webbrowser.open('http://localhost:8080')
    server.serve_forever()
