"""_client_gone: live socket reports False, closed peer reports True."""
import os, socket, sys, threading
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server as s  # noqa: E402

srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(1)
port = srv.getsockname()[1]
c = socket.create_connection(("127.0.0.1", port)); conn, _ = srv.accept()
assert s._client_gone(conn) is False, "open peer"
c.sendall(b"x")
assert s._client_gone(conn) is False, "unread data is not EOF"
conn.recv(1)
c.close()
import time; time.sleep(0.05)
assert s._client_gone(conn) is True, "closed peer"
print("OK")
