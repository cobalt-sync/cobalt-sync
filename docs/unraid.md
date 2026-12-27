# Run the server on Unraid

The [template](../templates/cobalt-sync.xml) runs the server as user 99, group 100, with a read-only system.

## Set up a new server

1. Open the Unraid terminal. Create the data folder and download the template. If your pool is not called `cache`, change the first path here and in the next step.

   ```sh
   install -d -m 700 -o 99 -g 100 /mnt/cache/appdata/cobalt-sync
   curl -fsSL -o /boot/config/plugins/dockerMan/templates-user/my-cobalt-sync.xml \
     https://raw.githubusercontent.com/cobalt-sync/cobalt-sync/main/templates/cobalt-sync.xml
   ```

2. In **Docker → Add Container**, select **cobalt-sync** under **Template**. Set **Allow first setup** to 1, check **Server data**, and choose **Apply**.

3. Read the setup code in the terminal. It works once.

   ```sh
   docker exec cobalt-sync cat /data/setup-code.txt
   ```

4. Give the server an HTTPS address. With the Tailscale plugin installed on Unraid, run this in the terminal. It prints the address.

   ```sh
   tailscale serve --bg 8787
   ```

   Or use a reverse proxy, such as SWAG or Nginx Proxy Manager, with WebSockets on. Do not forward port 8787 to the internet.

5. [Install the plugin and connect the first device](index.md#2-install-the-plugin) with that address and the code.

6. Edit the container and set **Allow first setup** back to 0.

## The data folder

Keep it directly on a pool, such as `/mnt/cache/appdata/cobalt-sync`. SQLite is not safe on `/mnt/user` or on a network share. The log warns about it.

## Update

1. Let your devices finish syncing.
2. Stop the container and copy the data, so you can go back.

   ```sh
   docker stop cobalt-sync
   cp -a /mnt/cache/appdata/cobalt-sync /mnt/cache/appdata/cobalt-sync-before-update
   ```

3. In **Docker**, choose **Check for Updates**, then **apply update** beside cobalt-sync, and start it.
4. Check that a device says **Up to date**. Then you can delete the copy.

To go back, change **Repository** to the version you came from, such as `ghcr.io/cobalt-sync/cobalt-sync:0.1.1-beta.32`, and put the copy back. A newer database does not always work with an older server.

## Backups

The server saves a checked copy of its database every 24 hours in `backups/snapshots` in the data folder and keeps 7. Copy them to another disk or place. **Hours between backups** and **Backups to keep** change this. Zero turns backups off. See [how to restore](recovery.md#restore-the-server-from-a-backup).
