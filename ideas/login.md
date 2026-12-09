# /login

**Status: Active (Security & Logistics)**

This document provides instructions for linking the local environment to the `clif-icu.com` website and managing authentication tokens.

## 1. Authentication and Linking

The `clif-icu.com` website allows you to securely link your local installation to a specific site's data environment.

### A. Generating a Token

1. **Visit `clif-icu.com`** and log in.
2. **Navigate to the "Link/Login" or "Tokens" section.**
3. **Generate a Token:** This token will be used by the agent to authenticate against the remote environment for updates and logging.
4. **Copy the Token:** You will paste this token into the CLIF CLI environment when prompted.

### B. The Local `clif` Folder

The CLIF CLI stores its configuration and tokens in the user's home directory: `~/.clif`.

- **`~/.clif/config.json`:** Contains the site ID and the token.
- **`~/.clif/environment.json`:** Stores the environment path and version.

The token should **never** be committed to Git or shared outside the local user's control.

## 2. The `clif` Command

When you run the `clif` command for the first time on a new project, it will prompt for credentials if they are not found in `~/.clif`.

1. **Enter Site ID:** Provide the site ID (e.g., `101`) that the project is associated with.
2. **Paste Token:** When prompted, paste the token you generated in the previous step.

The `clif` tool will then create the necessary local files and prepare the project for the `run.md` workflow.

## 3. Security Best Practices

- **Token Sensitivity:** The token is a secret. If you suspect it has been compromised (e.g., shared with a colleague), you should **regenerate the token** on `clif-icu.com` and update your local `~/.clif/config.json` to reflect the new token.
- **Git Security:** Ensure that your `.gitignore` file in the project's root directory includes `~/.clif/` and any temporary data files that are not part of the permanent `data/` storage.

---
*This document is a template for internal use. It should be updated as the CLIF system evolves.*