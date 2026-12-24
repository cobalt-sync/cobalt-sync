# The libraries Obsidian needs, and a screen nobody sees.
FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
  xvfb libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libnotify4 \
  libsecret-1-0 dbus && rm -rf /var/lib/apt/lists/*
