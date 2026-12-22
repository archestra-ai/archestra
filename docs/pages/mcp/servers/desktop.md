---
title: Desktop MCP Servers
description: Let Archestra use MCP servers running on your device, through the MCP bridge
order: 5
beta: "Configuration and behaviour may change in later releases."
---

<!-- Renaming/deleting this file? Add a redirect in docs/redirects.json. -->
<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Let Archestra use MCP servers running on your device.

Archestra runs MCP servers as pods in the Kubernetes cluster where it's deployed. Some MCP servers can't run this way. For example, software such as MATLAB can run only on your machine, or licensing restrictions might require software to run on a specific laptop.

In this case, add them as desktop MCP servers, and Archestra uses them on your machine.
A desktop MCP server runs on each person's device, and agents reach it through the [MCP bridge](/docs/reference/archestra-cli).

In the docs below, we will go through connecting your machine to Archestra and configuring it to use MATLAB.

## Link Your Device

A desktop MCP server runs on a device that is linked to your account. Link your device first, in Personal Settings.

1. Go to **Personal Settings → Device**, and click **Set up the MCP bridge**.
2. Copy the command, and paste it in a terminal on your device. On Windows, click **Use the Windows command** and paste it in PowerShell.

The command signs the device in to Archestra and links it to your account by itself, so there is nothing to approve. The dialog says when the device is linked, and the **Device** tab then shows it as **Online**. A device that is already signed in, from `archestra login` or the tray icon, links with that sign-in.

The command works once, for 10 minutes, and opening the dialog again gives a new one that replaces it. Treat it like a password: whoever runs it first signs their device in to your account. If it expired, open the dialog again for a new one.

![The Device tab of Personal Settings with a linked device that is online](/docs/automated_screenshots/mcp-servers-desktop_device.webp)

- The command installs the MCP bridge, the program that starts MCP servers on your device. It runs in the background, and starts again each time you log in.
- To stop, update, or remove the MCP bridge, see the [Archestra CLI](/docs/reference/archestra-cli).
- You have one device. Linking another one replaces it.

## Add a Desktop MCP Server

The command you enter here is the command that runs on your device. You need [`mcpRegistry:create`](/docs/reference/permissions#mcpRegistry:create).

1. Go to **MCP Registry**, click **Add MCP Server**, then **Start from scratch**.
2. Enter a **Name**, and under **Hosting** pick **Desktop**.
3. Under **Command**, enter the command that starts the MCP server.
4. Click **Add Server**.

![The Add MCP Server form with Desktop hosting and a command](/docs/automated_screenshots/mcp-servers-desktop_add.webp)

The program that the command starts must already be installed on the device. Archestra does not install it.

- The same command runs on each person's device. Write `$USER` and `$HOME` for the user name and the home folder of that device.
- No shell runs the command, so `~` and pipes do not work.

## Connect the Server

Connecting starts the MCP server on your linked device. After **Add Server**, you are on **Test Connection**.

1. Click **Connect**.
2. To add your own arguments to the command, enter them under **Arguments (one per line)**. Then click **Connect**.
3. When the dialog says that the server is connected, click **Open chat**.

## Example: MATLAB

Ask an agent for a plot, and MATLAB draws it on your device. This example uses the [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) from MathWorks.

1. Add a desktop MCP server named `MATLAB` with this command. Change the paths to where the MATLAB MCP Server is already installed on your device:

   ```text
   $HOME/matlab-mcp/matlab-mcp-server --initial-working-folder=$HOME/matlab-mcp/project
   ```

2. Click **Connect**, then **Open chat**.
3. Send this message:

   ```text
   In MATLAB, plot sin(x) from 0 to 2π and tell me its maximum value.
   ```

MATLAB opens the figure on your device, and the agent answers with what MATLAB found.

![A chat that asks MATLAB for a sine plot, next to the MATLAB figure it produced](/docs/desktop-mcp-matlab.webp)

## Fix a Server That Does Not Connect

Find what you see in **MCP Registry** or in the dialog, then fix it on your device.

| You see | Do this |
| --- | --- |
| **Device not linked** | Click it, and [link your device](#link-your-device). |
| **Waiting for your device** | Click it to open **Personal Settings → Device**. If the device is **Offline**, wake it, or run `archestra bridge start` on it. |
| **The program … was not found on this device.** | Install the program that the command starts, or put it on your `PATH`. The MCP bridge picks it up automatically. |

On any other error, run `archestra bridge status` to find the log file, and read the server's errors there.
