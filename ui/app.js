(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const api = async (path, body) => {
    const response = await fetch("/plugins/pocket/api/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok || !data || data.ok === false) {
      throw new Error((data && data.message) || "操作失败，请稍后重试。");
    }
    return data;
  };

  const state = {
    kind: "link",
    status: "all",
    tag: "",
    query: "",
    limit: 30,
    items: [],
    total: 0,
    currentId: null,
    currentItem: null,
  };

  let noticeTimer = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function showNotice(text) {
    const notice = $("notice");
    const error = $("error");
    error.hidden = true;
    error.textContent = "";
    notice.textContent = text;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => { notice.hidden = true; }, 5000);
  }

  function showError(text) {
    const notice = $("notice");
    const error = $("error");
    notice.hidden = true;
    error.textContent = text;
    error.hidden = false;
  }

  function clearMessages() {
    $("notice").hidden = true;
    $("error").hidden = true;
    $("notice").textContent = "";
    $("error").textContent = "";
  }

  function setKind(kind) {
    state.kind = kind === "note" ? "note" : "link";
    const link = state.kind === "link";
    $("kindLinkBtn").setAttribute("aria-selected", String(link));
    $("kindNoteBtn").setAttribute("aria-selected", String(!link));
    $("linkFields").hidden = !link;
    $("noteFields").hidden = link;
    $("titleInput").placeholder = link ? "不填就自动用网页标题" : "不填就自动用文字开头一句";
    $("noteInput").placeholder = link ? "为什么收藏、之后想看哪部分" : "可选备注，写下补充说明";
  }

  function parseTags(value) {
    return String(value || "")
      .split(/[,，]/)
      .map((tag) => tag.trim().replace(/^#+/, "").trim())
      .filter(Boolean);
  }

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false,
      });
    } catch {
      return date.toLocaleString();
    }
  }

  function updateStats(data) {
    $("statTotal").textContent = String(data.total);
    $("statUnread").textContent = String(data.unreadCount);
    $("statFavorite").textContent = String(data.favoriteCount);
    $("countBadge").textContent = `${data.total} 条`;
    const select = $("tagSelect");
    select.replaceChildren();
    const all = new Option("全部标签", "");
    select.add(all);
    for (const tag of data.tags || []) {
      select.add(new Option(`${tag.name}（${tag.count}）`, tag.name));
    }
    if (state.tag && !(data.tags || []).some((tag) => tag.name.toLowerCase() === state.tag.toLowerCase())) {
      state.tag = "";
      select.value = "";
    } else {
      select.value = state.tag;
    }
  }

  function badge(text, className) {
    return el("span", "wl-badge" + (className ? " " + className : ""), text);
  }

  function renderList() {
    const area = $("listArea");
    area.replaceChildren();
    if (!state.items.length) {
      const empty = el("div", "pocket-empty", state.query || state.tag || state.status !== "all"
        ? "没有找到符合条件的收藏。换个关键词或筛选试试。"
        : "口袋里还没有收藏。先在上面收进一条链接或一段文字吧。");
      area.append(empty);
      $("moreBtn").hidden = true;
      return;
    }
    for (const item of state.items) {
      const button = el("button", "pocket-item" + (item.read ? " is-read" : "") + (item.id === state.currentId ? " is-active" : ""));
      button.type = "button";
      button.dataset.id = item.id;
      button.setAttribute("aria-label", `打开收藏：${item.title}`);

      const top = el("div", "pocket-item-top");
      top.append(el("span", "pocket-item-title", item.title));
      if (item.favorite) top.append(badge("星标"));
      top.append(badge(item.read ? "已读" : "待看"));
      if (item.snapshotStatus === "failed" && !item.content) {
        const failed = badge("快照失败", "pocket-badge-failed");
        if (item.snapshotError) failed.title = item.snapshotError;
        top.append(failed);
      }
      button.append(top);

      const summary = item.snippet || item.summary || item.note || (item.kind === "link" ? "链接已保存，还没有正文快照。" : "（无正文）");
      button.append(el("p", "pocket-item-summary", summary));

      if (item.tags && item.tags.length) {
        const tags = el("div", "pocket-tags");
        for (const tag of item.tags) tags.append(el("span", "pocket-tag", tag));
        button.append(tags);
      }

      const footer = el("div", "pocket-item-footer");
      footer.append(el("span", "", formatDate(item.updatedAt)));
      footer.append(el("span", "", `${item.contentChars} 字`));
      button.append(footer);

      button.addEventListener("click", () => { openDetail(item.id).catch((error) => showError(error.message)); });
      area.append(button);
    }
    $("moreBtn").hidden = state.items.length >= state.total;
  }

  async function loadList(reset) {
    if (reset) {
      state.items = [];
      state.offset = 0;
    }
    const offset = reset ? 0 : state.items.length;
    const data = await api("list", {
      query: state.query,
      tag: state.tag,
      status: state.status,
      limit: state.limit,
      offset,
    });
    state.total = data.total;
    state.items = reset ? data.items : state.items.concat(data.items);
    updateStats(data);
    renderList();
  }

  function renderDetail() {
    const item = state.currentItem;
    if (!item) {
      $("detailEmpty").hidden = false;
      $("detailView").hidden = true;
      return;
    }
    $("detailEmpty").hidden = true;
    $("detailView").hidden = false;
    $("detailHeading").textContent = item.title;
    $("detailStatusBadge").textContent = `${item.kind === "link" ? "链接" : "文字"} · ${item.read ? "已读" : "待看"}${item.favorite ? " · 星标" : ""}`;

    const safeLink = typeof item.url === "string" && /^https?:\/\//i.test(item.url);
    if (safeLink) {
      $("detailLinkRow").hidden = false;
      const link = $("detailLink");
      link.href = item.url;
      link.textContent = item.url;
    } else {
      $("detailLinkRow").hidden = true;
      $("detailLink").removeAttribute("href");
      $("detailLink").textContent = "";
    }

    const warn = $("detailSnapshotWarn");
    if (item.kind === "link" && item.snapshotStatus === "failed" && !item.content) {
      warn.textContent = `没有抓到正文快照：${item.snapshotError || "未知原因"}。原链接已经保留，可以点上面的链接打开。`;
      warn.hidden = false;
    } else {
      warn.hidden = true;
      warn.textContent = "";
    }

    $("editTitle").value = item.title || "";
    $("editNote").value = item.note || "";
    $("editTags").value = (item.tags || []).join(", ");
    $("editRead").checked = item.read === true;
    $("editFavorite").checked = item.favorite === true;

    const meta = [`收藏于 ${formatDate(item.createdAt)}`, `更新于 ${formatDate(item.updatedAt)}`];
    if (item.fetchedAt) meta.push(`快照于 ${formatDate(item.fetchedAt)}`);
    meta.push(`${item.content.length} 字`);
    $("detailMeta").textContent = meta.join(" · ");

    const preview = item.content
      ? (item.content.length > 6000
        ? item.content.slice(0, 6000) + `\n\n…（共 ${item.content.length} 字，此处预览前 6000 字）`
        : item.content)
      : (item.kind === "link" ? "（还没有抓到正文，原链接已保存。）" : "（没有文字内容。）");
    $("detailContent").textContent = preview;
  }

  async function openDetail(id) {
    const data = await api("get", { id });
    state.currentId = data.item.id;
    state.currentItem = data.item;
    renderDetail();
    renderList();
  }

  async function saveNew() {
    clearMessages();
    const url = $("urlInput").value.trim();
    const text = $("textInput").value.trim();
    if (state.kind === "link" && !url) { showError("请先粘贴要收藏的网页链接。"); $("urlInput").focus(); return; }
    if (state.kind === "note" && !text) { showError("请先写一段要收藏的文字。"); $("textInput").focus(); return; }
    const tags = parseTags($("tagsInput").value);
    const body = state.kind === "link"
      ? { url, title: $("titleInput").value.trim(), note: $("noteInput").value.trim(), tags }
      : { text, title: $("titleInput").value.trim(), note: $("noteInput").value.trim(), tags };
    const button = $("saveBtn");
    const oldLabel = button.textContent;
    button.disabled = true;
    button.textContent = state.kind === "link" ? "正在抓取并保存…" : "正在保存…";
    try {
      const data = await api("save", body);
      $("urlInput").value = "";
      $("textInput").value = "";
      $("titleInput").value = "";
      $("noteInput").value = "";
      $("tagsInput").value = "";
      const item = data.item;
      if (item.snapshotStatus === "failed" && !item.content) {
        showNotice(`已保存链接，但快照没抓到：${item.snapshotError || "未知原因"}`);
      } else {
        showNotice(data.duplicate ? "这条链接已经在口袋里，已更新原条目。" : "已收进口袋。");
      }
      await loadList(true);
      if (item && item.id) await openDetail(item.id);
    } catch (error) {
      showError(error.message || "保存失败。");
    } finally {
      button.disabled = false;
      button.textContent = oldLabel;
    }
  }

  async function saveDetail() {
    clearMessages();
    if (!state.currentId) return;
    const title = $("editTitle").value.trim();
    if (!title) { showError("标题不能为空。"); $("editTitle").focus(); return; }
    const button = $("updateBtn");
    const oldLabel = button.textContent;
    button.disabled = true;
    button.textContent = "保存中…";
    try {
      const id = state.currentId;
      await api("update", {
        id,
        patch: {
          title,
          note: $("editNote").value.trim(),
          tags: parseTags($("editTags").value),
          read: $("editRead").checked,
          favorite: $("editFavorite").checked,
        },
      });
      showNotice("已保存修改。");
      await loadList(true);
      await openDetail(id);
    } catch (error) {
      showError(error.message || "修改失败。");
    } finally {
      button.disabled = false;
      button.textContent = oldLabel;
    }
  }

  async function deleteDetail() {
    clearMessages();
    if (!state.currentId) return;
    if (!window.confirm("确定删除这条收藏吗？删除后不能恢复。")) return;
    const button = $("deleteBtn");
    const oldLabel = button.textContent;
    button.disabled = true;
    button.textContent = "删除中…";
    try {
      const id = state.currentId;
      await api("delete", { id, confirm: true });
      state.currentId = null;
      state.currentItem = null;
      renderDetail();
      showNotice("已删除这条收藏。");
      await loadList(true);
    } catch (error) {
      showError(error.message || "删除失败。");
    } finally {
      button.disabled = false;
      button.textContent = oldLabel;
    }
  }

  async function exportData() {
    clearMessages();
    try {
      const data = await api("export", {});
      const payload = { schemaVersion: data.schemaVersion, exportedAt: data.exportedAt, items: data.items };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `pocket-${stamp}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showNotice("已导出 JSON 文件。");
    } catch (error) {
      showError(error.message || "导出失败。");
    }
  }

  async function importFile(file) {
    clearMessages();
    if (!file) return;
    if (file.size > 128 * 1024 * 1024) { showError("导入文件太大，最多 128 MB。"); return; }
    try {
      const text = await file.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error("文件不是有效的 JSON。"); }
      const data = await api("import", { data: parsed });
      const result = data.result;
      showNotice(`导入完成：新增 ${result.added} 条，跳过 ${result.skipped} 条。`);
      await loadList(true);
    } catch (error) {
      showError(error.message || "导入失败。");
    } finally {
      $("importFile").value = "";
    }
  }

  function bind() {
    $("kindLinkBtn").addEventListener("click", () => setKind("link"));
    $("kindNoteBtn").addEventListener("click", () => setKind("note"));
    $("saveBtn").addEventListener("click", () => { saveNew().catch((error) => showError(error.message)); });

    let searchTimer = 0;
    $("searchInput").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        state.query = $("searchInput").value.trim();
        loadList(true).catch((error) => showError(error.message));
      }, 250);
    });
    for (const tab of document.querySelectorAll(".pocket-status-tabs .wl-tab")) {
      tab.addEventListener("click", () => {
        state.status = tab.dataset.status || "all";
        for (const other of document.querySelectorAll(".pocket-status-tabs .wl-tab")) {
          other.setAttribute("aria-selected", String(other === tab));
        }
        loadList(true).catch((error) => showError(error.message));
      });
    }
    $("tagSelect").addEventListener("change", () => {
      state.tag = $("tagSelect").value;
      loadList(true).catch((error) => showError(error.message));
    });
    $("moreBtn").addEventListener("click", () => loadList(false).catch((error) => showError(error.message)));

    $("updateBtn").addEventListener("click", () => { saveDetail().catch((error) => showError(error.message)); });
    $("deleteBtn").addEventListener("click", () => { deleteDetail().catch((error) => showError(error.message)); });
    $("exportBtn").addEventListener("click", () => { exportData().catch((error) => showError(error.message)); });
    $("importFile").addEventListener("change", (event) => {
      const file = event.target.files && event.target.files[0];
      importFile(file).catch((error) => showError(error.message));
    });
  }

  setKind("link");
  bind();
  loadList(true).catch((error) => showError(error.message || "收藏加载失败。"));
})();