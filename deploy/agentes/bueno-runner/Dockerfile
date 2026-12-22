# SSH execution runner for the BuenoNetworks org on the shared Paperclip
# instance (design: doc/plans/2026-12-21-company-pinned-environment-design.md §4).
# Agent runs of the pinned company execute here as `runner`, never in the
# server container, so they cannot read /paperclip or reach the database.
FROM node:24-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.354

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server git tar ca-certificates bash curl procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && useradd --create-home --shell /bin/bash runner \
 && usermod -p "*" runner \
 && mkdir -p /home/runner/work /home/runner/.ssh /etc/ssh/keys /run/sshd \
 && chown -R runner:runner /home/runner \
 && chmod 700 /home/runner/.ssh \
 && rm -f /etc/ssh/ssh_host_*

COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh /usr/local/sbin/entrypoint.sh
RUN chmod 755 /usr/local/sbin/entrypoint.sh

EXPOSE 22
ENTRYPOINT ["/usr/local/sbin/entrypoint.sh"]
