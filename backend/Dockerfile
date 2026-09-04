FROM drogonframework/drogon:latest AS builder
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcurl4-openssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY CMakeLists.txt ./
COPY src ./src
RUN cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    && cmake --build build --parallel 1 \
    && mkdir -p /runtime/lib \
    && (ldd /src/build/xichat_backend; ldd /usr/bin/curl) | awk '/=> \// {print $3} /^\// {print $1}' | sort -u | xargs -r -I '{}' cp -L '{}' /runtime/lib/

FROM ubuntu:22.04
COPY --from=builder /runtime/lib /usr/local/lib/xichat
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /usr/bin/curl /usr/bin/curl
COPY --from=builder /src/build/xichat_backend /usr/local/bin/xichat_backend
ENV LD_LIBRARY_PATH=/usr/local/lib/xichat \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
EXPOSE 8080
CMD ["/usr/local/bin/xichat_backend"]
