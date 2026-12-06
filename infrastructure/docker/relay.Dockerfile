# syntax=docker/dockerfile:1
# Independent Collective community relay. Build from the repository root:
#   docker build -f infrastructure/docker/relay.Dockerfile -t collective/relay .
# Behind a TLS-intercepting proxy, pass its CA bundle as a build secret
# (used only during the build, never stored in the image):
#   docker build --secret id=proxy_ca,src=/path/to/ca.crt ...
FROM golang:1.27-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=secret,id=proxy_ca,required=false \
    if [ -s /run/secrets/proxy_ca ]; then export SSL_CERT_FILE=/run/secrets/proxy_ca; fi; \
    go mod download
COPY backend ./backend
COPY network ./network
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/relay ./backend/cmd/relay

FROM debian:bookworm-slim
# Public CA roots from the builder (no package manager needed at runtime).
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin collective
COPY --from=build /out/relay /usr/local/bin/relay
# The relay's libp2p identity lives here; mount a volume to keep its peer id.
RUN mkdir -p /data && chown 10001:10001 /data
VOLUME /data
USER 10001:10001
ENV HTTP_ADDR=:8090 P2P_KEY_FILE=/data/relay-p2p.key
EXPOSE 8090 4201
ENTRYPOINT ["/usr/local/bin/relay"]
CMD ["serve"]
