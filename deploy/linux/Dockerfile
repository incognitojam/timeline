FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 --shell /usr/sbin/nologin timeline \
    && chmod 700 /home/timeline

WORKDIR /opt/timeline
COPY --chown=timeline:timeline bin/ bin/
COPY --chown=timeline:timeline Resources/ Resources/

USER timeline
ENV HOME=/home/timeline TIMELINE_HOST=0.0.0.0 TMPDIR=/home/timeline/tmp
# Extract large exports on the home volume, outside the /tmp memory filesystem.
RUN mkdir -m 700 "$TMPDIR"
ENTRYPOINT ["/opt/timeline/bin/timeline-service"]
