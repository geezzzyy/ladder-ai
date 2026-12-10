# Security

ladder runs code written by AI models on your computer. Keeping that code confined is the main thing it has to get right, so reports of ways out are very welcome.

## Reporting a problem

Please report it privately, not in a public issue: on the project's GitHub page, open the **Security** tab and choose **Report a vulnerability**. Say what you did, what happened, and which system you were on (macOS, Linux or WSL). A small example that shows the problem helps most.

You will get a reply within a week. Please give us a reasonable time to fix the problem before describing it publicly.

## What counts

- Code run by the agent or by a project's checks reading, changing or sending out something it should not be able to reach: files outside the working copy, API keys, other programs.
- A change reaching your real project without you applying it.
- The web app (`ladder serve`) being reachable without the pairing code, or from another website.
- The editor plugin being made to run commands by content shown in its panel.

## What is already known

The README lists the limits of the sandbox under "What this does not protect against". Those are known; ideas for closing them are still welcome.

## Supported versions

Only the latest release gets fixes.
