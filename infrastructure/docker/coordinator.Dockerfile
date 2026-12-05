# syntax=docker/dockerfile:1
# Collective AI coordinator. Build from the repository root:
#   docker build -f infrastructure/docker/coordinator.Dockerfile -t collective/coordinator .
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
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/coordinator ./backend/cmd/coordinator

FROM debian:bookworm-slim
# Public CA roots from the builder (no package manager needed at runtime).
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin collective
COPY --from=build /out/coordinator /usr/local/bin/coordinator
USER 10001:10001
ENV HTTP_ADDR=:8080
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD ["/usr/local/bin/coordinator", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/coordinator"]
CMD ["serve"]
