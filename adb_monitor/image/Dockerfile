# What a phone runs in. Tinydroid shows web pages with the Chromium of its computer, and here that is the container.
# docker build -t farmdroid-phone:1 image
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core ca-certificates && rm -rf /var/lib/apt/lists/*
# takes away what Chromium leaves behind when it ends
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
RUN useradd --system --no-create-home --shell /usr/sbin/nologin web
COPY web web-between web-ask /usr/local/bin/
RUN chmod 755 /usr/local/bin/web*
ENV TINYDROID_BROWSER=/usr/local/bin/web
ENTRYPOINT ["/usr/bin/tini", "--"]
