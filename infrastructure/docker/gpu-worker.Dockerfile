# syntax=docker/dockerfile:1
# Collective AI worker with llama.cpp's llama-server, pinned to a commit.
# The worker only makes outbound connections (no port is exposed) and runs as
# an unprivileged user. Build from the repository root:
#   docker build -f infrastructure/docker/gpu-worker.Dockerfile -t collective/gpu-worker .
#
# CPU build by default. For NVIDIA GPUs:
#   --build-arg BUILD_IMAGE=nvidia/cuda:12.6.3-devel-ubuntu24.04 \
#   --build-arg RUN_IMAGE=nvidia/cuda:12.6.3-runtime-ubuntu24.04 --build-arg GGML_CUDA=ON
# (the CUDA devel image must provide git, g++ and make) and run with --gpus all.
# Behind a TLS-intercepting proxy: --secret id=proxy_ca,src=/path/to/ca.crt
ARG LLAMA_CPP_COMMIT=a105b192467c08611c1a00aec4f322bb947275ee
ARG BUILD_IMAGE=golang:1.27-bookworm
ARG RUN_IMAGE=debian:bookworm-slim

FROM ${BUILD_IMAGE} AS llama
ARG LLAMA_CPP_COMMIT
ARG GGML_CUDA=OFF
ARG TARGETARCH
ARG CMAKE_VERSION=3.31.6
# Pinned CMake release, checked against the published SHA-256.
RUN --mount=type=secret,id=proxy_ca,required=false \
    set -eu; if [ -s /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x86_64;  sum=5a1133ff103c71eb5120e2cc3de922733e7d8a26a98ae716397e8676adb367bf ;; \
      arm64) arch=aarch64; sum=b4cc788d63112b2749b40627e719eb5d3b8ed8f00c36d77189f4019cfe64bc9e ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/cmake.tgz "https://github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/cmake-${CMAKE_VERSION}-linux-${arch}.tar.gz"; \
    echo "${sum}  /tmp/cmake.tgz" | sha256sum -c -; \
    mkdir -p /opt/cmake && tar -xzf /tmp/cmake.tgz -C /opt/cmake --strip-components=1 && rm /tmp/cmake.tgz
ENV PATH=/opt/cmake/bin:$PATH
WORKDIR /llama
RUN --mount=type=secret,id=proxy_ca,required=false \
    if [ -s /run/secrets/proxy_ca ]; then export GIT_SSL_CAINFO=/run/secrets/proxy_ca; fi; \
    git init -q . && git remote add origin https://github.com/ggml-org/llama.cpp.git \
 && git fetch -q --depth 1 origin ${LLAMA_CPP_COMMIT} && git checkout -q FETCH_HEAD
# Static llama-server without OpenMP or libcurl: the worker downloads and
# verifies models itself, so the runtime image needs no extra packages.
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=${GGML_CUDA} -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF \
      -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=ON -DBUILD_SHARED_LIBS=OFF \
 && cmake --build build --target llama-server -j"$(nproc)"

FROM golang:1.27-bookworm AS worker
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=secret,id=proxy_ca,required=false \
    if [ -s /run/secrets/proxy_ca ]; then export SSL_CERT_FILE=/run/secrets/proxy_ca; fi; \
    go mod download
COPY network ./network
COPY workers ./workers
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/collective-worker ./workers/gpu-worker

FROM ${RUN_IMAGE}
COPY --from=worker /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN useradd --system --uid 10001 --create-home --home-dir /var/lib/collective --shell /usr/sbin/nologin collective
COPY --from=llama /llama/build/bin/llama-server /usr/local/bin/llama-server
COPY --from=worker /out/collective-worker /usr/local/bin/collective-worker
USER 10001:10001
ENV COLLECTIVE_WORKER_DATA=/var/lib/collective LLAMA_SERVER_BIN=/usr/local/bin/llama-server
VOLUME ["/var/lib/collective"]
ENTRYPOINT ["/usr/local/bin/collective-worker"]
CMD ["run"]
