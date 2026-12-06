# syntax=docker/dockerfile:1
# A self-contained relay for free hosting (e.g. a free Render web service):
# the relay, its own PostgreSQL and the news bots in one container, with no
# paid database. The database lives on the container's disk, so it starts
# empty after every restart; the news bots post again on start, and the
# apps re-publish people's own signed posts and accounts to a relay that
# lost them (see docs/deploy-free.md). Build from the repository root:
#   docker build -f infrastructure/docker/relay-hosted.Dockerfile .
FROM golang:1.27-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
# Behind a TLS-intercepting proxy, pass its CA as a build secret (not kept in the image).
RUN --mount=type=secret,id=proxy_ca,required=false \
    if [ -s /run/secrets/proxy_ca ]; then export SSL_CERT_FILE=/run/secrets/proxy_ca; fi; \
    go mod download
COPY backend ./backend
COPY network ./network
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/relay ./backend/cmd/relay \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/newsbot ./backend/cmd/newsbot

# The official PostgreSQL image: the database binaries without a package install.
FROM postgres:17-bookworm
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/relay /out/newsbot /usr/local/bin/
COPY infrastructure/docker/relay-hosted.sh /usr/local/bin/relay-hosted
USER postgres
ENV PORT=10000 DATA_DIR=/var/lib/postgresql/collective RELAY_POW_BITS=14 NEWSBOT_INTERVAL=20m NEWSBOT_PER_FEED=3 NEWSBOT_PACE=4s TRUST_PROXY_HEADERS=true
EXPOSE 10000
ENTRYPOINT []
CMD ["/usr/local/bin/relay-hosted"]
