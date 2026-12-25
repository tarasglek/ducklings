// Test host for durable_sqlite.c: a Durable Object in a local workerd, over HTTP.
#include "durable_sqlite.h"
#include <arpa/inet.h>
#include <cstdlib>
#include <cstring>
#include <map>
#include <mutex>
#include <netinet/tcp.h>
#include <string>
#include <unistd.h>

namespace {
std::mutex lock;
std::map<int, std::string> objects; // connection or cursor -> its object
thread_local struct Socket {
	int fd = -1;
	~Socket() {
		close(fd);
	}
} connection;
thread_local std::string error;

std::string Escape(const std::string &s) {
	std::string r;
	char b[4];
	for (unsigned char c : s) {
		snprintf(b, sizeof(b), "%%%02x", c);
		r += b;
	}
	return r;
}

[[noreturn]] void Die(const char *what) {
	perror(what);
	abort();
}

// Returns the result code; the rest of the response goes to body.
int Call(const std::string &object, const char *op, int id, int arg, const std::string &in, std::string &body) {
	int &sock = connection.fd;
	char closed; // workerd hangs up on an idle connection
	if (sock >= 0 && recv(sock, &closed, 1, MSG_PEEK | MSG_DONTWAIT) == 0) {
		close(sock);
		sock = -1;
	}
	if (sock < 0) {
		sockaddr_in a {};
		a.sin_family = AF_INET;
		a.sin_port = htons(atoi(getenv("DURABLE_PORT")));
		a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
		sock = socket(AF_INET, SOCK_STREAM, 0);
		int one = 1;
		setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
		if (connect(sock, (sockaddr *)&a, sizeof(a))) {
			Die("connect");
		}
	}
	auto out = std::string("POST /") + op + "?o=" + Escape(object) + "&id=" + std::to_string(id) +
	           "&arg=" + std::to_string(arg) + " HTTP/1.1\r\nHost: x\r\nContent-Length: " + std::to_string(in.size()) +
	           "\r\n\r\n" + in;
	for (size_t n = 0; n < out.size();) {
		auto w = send(sock, out.data() + n, out.size() - n, MSG_NOSIGNAL);
		if (w <= 0) {
			Die("send");
		}
		n += w;
	}
	std::string r;
	size_t head = std::string::npos, want = 0;
	char b[65536];
	while (head == std::string::npos || r.size() < head + want) {
		auto n = recv(sock, b, sizeof(b), 0);
		if (n <= 0) {
			Die("recv");
		}
		r.append(b, n);
		if (head == std::string::npos && (head = r.find("\r\n\r\n")) != std::string::npos) {
			head += 4;
			auto at = strcasestr(r.c_str(), "content-length:");
			if (strncmp(r.c_str() + 9, "200", 3) || !at) {
				fprintf(stderr, "durable host: %s\n", r.c_str());
				abort();
			}
			want = atoi(at + 15);
		}
	}
	int rc;
	memcpy(&rc, r.data() + head, 4);
	body = r.substr(head + 4);
	return rc;
}

std::string Object(int id) {
	std::lock_guard<std::mutex> guard(lock);
	return objects[id];
}
} // namespace

// Ids are unique per object only, so give the caller its own.
static std::map<int, int> remote;
static int last;
static int Add(const std::string &object, int id) {
	std::lock_guard<std::mutex> guard(lock);
	objects[++last] = object;
	remote[last] = id;
	return last;
}
static int Remote(int id) {
	std::lock_guard<std::mutex> guard(lock);
	return remote[id];
}

int durable_open(const char *path) {
	if (!getenv("DURABLE_PORT") || !strcmp(path, ":memory:")) {
		return 0;
	}
	std::string body;
	return Add(path, Call(path, "connect", 0, 0, "", body));
}
int durable_exec(int conn, int op, const char *sql, int len) {
	std::string body, object = Object(conn);
	int rc = Call(object, "exec", Remote(conn), op, std::string(sql, len), body);
	if (rc < 0) {
		error = body;
	}
	return rc > 0 && op == DURABLE_READ ? Add(object, rc) : rc;
}
int durable_schema(int conn) {
	std::string body;
	int rc = Call(Object(conn), "schema", Remote(conn), 0, "", body);
	if (rc < 0) {
		error = body;
	}
	return rc;
}
int durable_next(int cursor, char *buf, int cap) {
	std::string body;
	int rc = Call(Object(cursor), "next", Remote(cursor), cap, "", body);
	if (rc > 0) {
		memcpy(buf, body.data(), rc);
	} else if (rc < 0) {
		error = body;
	}
	return rc;
}
void durable_close(int cursor) {
	std::string body;
	Call(Object(cursor), "close", Remote(cursor), 0, "", body);
}
int durable_changes(int conn) {
	std::string body;
	return Call(Object(conn), "changes", Remote(conn), 0, "", body);
}
void durable_error(int, char *buf, int cap) {
	snprintf(buf, cap, "%s", error.c_str());
}
