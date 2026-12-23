# Previews on a copy (Digital Twin)

Before approving a change to a website, you can try it on a copy. Open the change on the Remediation page and choose **Preview on a copy**. Anyone with write access can do this; it never touches the real site.

## Static HTML

1. SiteSense copies the project folder into `<data dir>/twins/`. It skips symbolic links, dot files (such as `.env` and `.git`) and dependency or build folders (`node_modules`, `.next`, `dist`, `build`, `out`). A project larger than 20,000 files or 200 MB is refused.
2. It checks that the copy holds exactly the plan's "before" content. If the project changed since planning, it stops: propose the change again.
3. It serves the copy with its own small static server on **127.0.0.1** and a random port. The server answers only GET and HEAD, serves no dot files, follows no links outside the copy, and sends `Content-Security-Policy: sandbox`, so scripts on the pages do not run when you open them.
4. It crawls and audits the copy, applies the change to the copy, then crawls and audits it again. The crawl only fetches from the copy's own address: links and sitemaps that point to the live site or any other host are not followed.
5. The change page shows the findings the change resolves, any new findings, and findings on pages the audit could not check before the change, because they were blocked by robots.txt, not reached or noindex. Those existed already and are listed separately. A sitemap declared in robots.txt on another host, such as the live site, cannot be fetched from the copy and shows as a sitemap problem. A link to the copy stays open on this computer until the preview expires.

Preview servers close after **30 minutes** (`SITESENSE_PREVIEW_TTL_MINUTES`, 1 to 1440), and their copy is deleted. At most **3** are open at once (`SITESENSE_PREVIEW_MAX`, up to 20). A preview crawls up to 200 pages (`SITESENSE_PREVIEW_MAX_PAGES`). Copies left by a stopped worker are deleted when a worker starts.

A preview runs in the worker process. Its address is reachable only from the machine running SiteSense.

## Next.js

SiteSense does not build or serve Next.js copies. Building runs the project's own code (configuration, plugins, data fetching) with SiteSense's privileges, needs its dependencies installed, and can take minutes. A Next.js preview copies the project, applies the change to the copy, and shows how SiteSense reads each changed page before and after: title, description, canonical and robots metadata, with inheritance from layouts. To see the built result, build the copy or a branch yourself.

## WordPress

A preview of a WordPress change needs a staging site. Connect the staging site as its own website and WordPress connection, propose the change there, and approve it there first. SiteSense does not copy WordPress sites.
