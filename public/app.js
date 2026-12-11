(function () {
  "use strict";

  var MODE = window.POCKET_FOLIO_MODE === "sample" ? "sample" : "local";
  var CATALOG = [
    {
      id: "signal",
      title: "The Last Relay",
      priceLabel: "1 test CKB",
      art: "signal.svg",
      number: "PF-01",
      summary: "A mountain radio asks for tomorrow’s weather in a call sign unused for sixteen years.",
      preview: "You are alone in the relay hut, with battery enough for two transmissions. The voice on the set uses your mother’s sign. This public preview ends before you answer, and it does not include either ending."
    },
    {
      id: "tide",
      title: "Tide Index",
      priceLabel: "2 test CKB",
      art: "tide.svg",
      number: "PF-02",
      summary: "The island library’s smallest patron returns a matchbox book whose pages are salt.",
      preview: "At low tide the returns hatch opens onto wet stone. A crab delivers an overdue slip for one missing beach. This public preview ends before you follow anyone, and it does not include an ending."
    }
  ];

  var state = {
    owned: {},
    demoWallets: [],
    simulated: [],
    sessionKnown: false,
    outage: "",
    orders: {},
    stories: {},
    sellerToken: "",
    playing: null,
    nodeId: ""
  };

  var booksEl = document.getElementById("books");
  var noticeEl = document.getElementById("notice");
  var modeEl = document.getElementById("mode");
  var railEl = document.getElementById("rail");
  var sheet = document.getElementById("sheet");
  var panel = document.getElementById("panel");
  var kicker = document.getElementById("dialog-kicker");
  var shelfNav = document.getElementById("shelf-nav");
  var sellerNav = document.getElementById("seller-nav");
  var restoreBtn = document.getElementById("restore");
  var shelfTitle = document.getElementById("shelf-title");
  var sellerPanel = document.getElementById("seller");

  function book(id) {
    return CATALOG.filter(function (item) { return item.id === id; })[0];
  }

  function say(text) {
    noticeEl.textContent = text || "";
  }

  function redact(text) {
    var value = String(text || "");
    if (state.sellerToken && value.indexOf(state.sellerToken) !== -1) {
      value = value.split(state.sellerToken).join("[token hidden]");
    }
    return value;
  }

  function shannons(amount) {
    var n = Number(amount);
    if (!isFinite(n)) return "amount not stated";
    if (n % 100000000 === 0) return (n / 100000000) + " test CKB";
    return n + " shannons";
  }

  function statusLabel(status) {
    if (status === "paid") return "Paid";
    if (status === "processing") return "Processing, not unlocked";
    if (status === "failed") return "Failed, not unlocked";
    if (status === "expired") return "Expired, not unlocked";
    return "Pending, not unlocked";
  }

  function api(path, options) {
    var opts = options || {};
    var headers = { accept: "application/json" };
    Object.keys(opts.headers || {}).forEach(function (key) { headers[key] = opts.headers[key]; });
    if (opts.body) headers["content-type"] = "application/json";
    return fetch(path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin"
    }).then(function (response) {
      return response.text().then(function (raw) {
        var data = {};
        if (raw) {
          try { data = JSON.parse(raw); }
          catch (err) { data = { error: "Store API returned a non-JSON response (" + response.status + ")" }; }
        }
        if (!response.ok) throw new Error(redact(data.error || ("Store API returned " + response.status)));
        return data;
      });
    }, function () {
      throw new Error("Store API unreachable");
    });
  }

  var WALLETS = {
    "channel": { label: "Pay from the demo wallet", note: "Demo wallet: a local devnet Fiber node with a funded channel to the seller." },
    "no-channel": { label: "Try the wallet with no channel", note: "Second demo wallet: it holds test CKB on chain but has no channel, so Fiber cannot route its payment." }
  };

  function nodeLine(order) {
    var parts = [];
    if (order.invoiceStatus) parts.push("Seller node says the invoice is " + order.invoiceStatus + ".");
    if (order.wallet) parts.push("Paying wallet says " + (order.walletStatus || "nothing yet") + ".");
    return parts.join(" ");
  }

  function applySession(session) {
    state.outage = "";
    state.sessionKnown = true;
    state.demoWallets = (session.demoWallets || []).filter(function (id) { return WALLETS[id]; });
    state.owned = {};
    (session.owned || []).forEach(function (id) { if (book(id)) state.owned[id] = true; });
    state.orders = {};
    (session.orders || []).forEach(function (order) { if (book(order.storyId)) state.orders[order.storyId] = order; });
    setModeLine();
    renderBooks();
    return Object.keys(state.owned).length;
  }

  function openOrder(id) {
    var order = state.orders[id];
    return order && (order.status === "pending" || order.status === "processing") ? order : null;
  }

  function setModeLine() {
    if (MODE === "sample") {
      railEl.textContent = "STATIC SAMPLE";
      modeEl.textContent = "No Fiber node is behind this page. Checkout steps here are simulated and labeled.";
      return;
    }
    railEl.textContent = "FIBER / LOCAL";
    modeEl.textContent = state.outage
      ? state.outage
      : (state.sessionKnown ? "Local store connected. Unlocks come only from a paid order." : "Connecting to the local store…");
  }

  function renderBooks() {
    booksEl.replaceChildren();
    CATALOG.forEach(function (item) {
      var card = document.createElement("article");
      card.className = "book";
      var art = document.createElement("div");
      art.className = "art";
      var img = document.createElement("img");
      img.src = item.art;
      img.alt = item.title + " cover";
      img.width = 640;
      img.height = 260;
      var num = document.createElement("span");
      num.className = "catalogno";
      num.textContent = item.number;
      art.append(img, num);
      var body = document.createElement("div");
      body.className = "cardbody";
      var eyebrow = document.createElement("div");
      eyebrow.className = "eyebrow";
      eyebrow.textContent = MODE === "sample" ? "Sample shelf" : "Interactive story";
      var title = document.createElement("h3");
      title.textContent = item.title;
      var summary = document.createElement("p");
      summary.className = "summary";
      summary.textContent = item.summary;
      var base = document.createElement("div");
      base.className = "cardbase";
      var price = document.createElement("span");
      price.className = "price";
      price.textContent = MODE === "sample" ? item.priceLabel + " · not for sale here" : item.priceLabel;
      var action = document.createElement("button");
      action.type = "button";
      var waiting = MODE === "local" && !state.owned[item.id] && openOrder(item.id);
      action.textContent = state.owned[item.id] ? "Read" : (waiting ? "Continue order" : "Preview");
      action.addEventListener("click", function () {
        if (state.owned[item.id]) openReader(item.id);
        else if (waiting) orderView(waiting);
        else openPreview(item.id);
      });
      if (waiting) price.textContent = item.priceLabel + " · " + statusLabel(waiting.status).toLowerCase();
      base.append(price, action);
      body.append(eyebrow, title, summary, base);
      card.append(art, body);
      booksEl.append(card);
    });
  }

  function closeSheet() {
    if (sheet.open) sheet.close();
    panel.replaceChildren();
  }

  function openSheet(kickerText) {
    kicker.textContent = kickerText;
    sheet.showModal();
    document.getElementById("close").focus();
  }

  function field(label, value, multiline) {
    var wrap = document.createElement("label");
    wrap.className = "field";
    wrap.textContent = label;
    var input = multiline ? document.createElement("textarea") : document.createElement("input");
    input.className = "input" + (multiline ? " invoice" : "");
    input.readOnly = true;
    input.value = value || "";
    wrap.append(document.createElement("br"), input);
    return wrap;
  }

  function openPreview(id) {
    var item = book(id);
    panel.replaceChildren();
    var img = document.createElement("img");
    img.className = "covermini";
    img.src = item.art;
    img.alt = "";
    var title = document.createElement("h3");
    title.id = "dialog-title";
    title.className = "dialogtitle";
    title.textContent = item.title;
    var copy = document.createElement("p");
    copy.className = "prose";
    copy.textContent = item.preview;
    var note = document.createElement("p");
    note.className = "note";
    note.textContent = MODE === "sample"
      ? "Static sample. The walkthrough below is simulated: it creates no order, settles no invoice, and holds no paid ending."
      : "The paid copy is fetched only after this browser session holds a paid entitlement.";
    var actions = document.createElement("div");
    actions.className = "actions";
    if (MODE === "sample") {
      var sampleBtn = document.createElement("button");
      sampleBtn.type = "button";
      sampleBtn.className = "secondary";
      sampleBtn.textContent = "Walk through a simulated checkout";
      sampleBtn.addEventListener("click", function () { renderSample(id); });
      actions.append(sampleBtn);
    } else {
      var buy = document.createElement("button");
      buy.type = "button";
      buy.className = "primary";
      buy.textContent = "Buy for " + item.priceLabel;
      buy.addEventListener("click", function () { startOrder(id, buy); });
      actions.append(buy);
    }
    panel.append(img, title, copy, note, actions);
    openSheet(MODE === "sample" ? "Static preview" : "Public preview");
  }

  function renderSample(id, outcome) {
    var item = book(id);
    panel.replaceChildren();
    var badge = document.createElement("div");
    badge.className = "badge sim";
    badge.textContent = "SIMULATED · NO PAYMENT";
    var title = document.createElement("h3");
    title.id = "dialog-title";
    title.className = "dialogtitle";
    title.textContent = item.title;
    var copy = document.createElement("p");
    copy.className = "note";
    var actions = document.createElement("div");
    actions.className = "actions";
    function choice(label, next, primary) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = primary ? "primary" : "secondary";
      btn.textContent = label;
      btn.addEventListener("click", function () {
        if (next) state.simulated.push({ storyId: id, outcome: next });
        renderSample(id, next);
      });
      actions.append(btn);
    }
    panel.append(badge, title, copy);
    if (!outcome) {
      copy.textContent = "Simulated order for " + item.priceLabel + ". In the local store this step shows a real Fiber invoice from the seller’s node and the story stays locked. This page has no node, so there is no invoice.";
      panel.append(field("Fiber invoice", "SIMULATED · no invoice exists", false));
      choice("Simulate a settled payment", "paid", true);
      choice("Simulate a failed payment", "failed", false);
    } else if (outcome === "failed") {
      copy.textContent = "Simulated result: failed, not unlocked. In the local store this happens when the paying wallet has no channel capacity. The invoice is cancelled, the story stays locked, and the seller sees the failed attempt apart from receipts.";
      choice("Start the simulation again", "", false);
    } else {
      copy.textContent = "Simulated result: paid. In the local store the story opens only after the seller’s node reports the invoice Paid, and the purchase is recorded once. Nothing was paid here.";
      var passage = document.createElement("p");
      passage.className = "prose";
      passage.textContent = id === "tide"
        ? "Sample passage, written for this page: a paper crab waits on the counter of a paper library. The real endings of Tide Index are not in this page."
        : "Sample passage, written for this page: a paper radio hums on a paper desk. The real endings of The Last Relay are not in this page.";
      panel.append(passage);
      choice("Start the simulation again", "", false);
    }
    panel.append(actions);
  }

  function rememberOrder(order) {
    state.orders[order.storyId] = order;
    if (order.status === "paid") state.owned[order.storyId] = true;
    renderBooks();
  }

  function orderView(order, busy) {
    panel.replaceChildren();
    var item = book(order.storyId);
    var badge = document.createElement("div");
    badge.className = "badge";
    badge.textContent = statusLabel(order.status);
    var title = document.createElement("h3");
    title.id = "dialog-title";
    title.className = "dialogtitle";
    title.textContent = item ? item.title : order.storyId;
    var amount = document.createElement("p");
    amount.className = "note";
    amount.textContent = "Invoice amount " + shannons(order.amountShannons) + ". " + nodeLine(order);
    panel.append(badge, title, amount);
    if (order.reason) {
      var reason = document.createElement("p");
      reason.className = "note warn";
      reason.textContent = order.reason;
      panel.append(reason);
    }
    panel.append(field("Order", order.id, false));
    panel.append(field("Payment hash", order.paymentHash || "Not assigned yet", false));
    panel.append(field("Fiber invoice", order.invoice || "No invoice returned", true));
    var feedback = document.createElement("p");
    feedback.className = "note";
    feedback.id = "feedback";
    var actions = document.createElement("div");
    actions.className = "actions";
    if (order.status === "paid") {
      feedback.textContent = "Paid once. The story is unlocked for this browser and cannot be charged again.";
      var read = document.createElement("button");
      read.type = "button";
      read.className = "primary";
      read.textContent = "Open the story";
      read.addEventListener("click", function () { openReader(order.storyId); });
      actions.append(read);
    } else {
      var check = document.createElement("button");
      check.type = "button";
      check.className = "secondary";
      check.textContent = "Check payment";
      check.disabled = !!busy;
      check.addEventListener("click", function () { reconcile(order.id, check); });
      actions.append(check);
      if (order.status === "pending" && state.demoWallets.length) {
        feedback.textContent = state.demoWallets.map(function (id) { return WALLETS[id].note; }).join(" ");
        state.demoWallets.forEach(function (id, index) {
          var pay = document.createElement("button");
          pay.type = "button";
          pay.className = index === 0 ? "primary" : "secondary";
          pay.textContent = WALLETS[id].label;
          pay.disabled = !!busy;
          pay.addEventListener("click", function () { demoPay(order.id, pay, id); });
          actions.append(pay);
        });
      } else if (order.status === "processing") {
        feedback.textContent = "Payment sent. Waiting for both nodes to finish. The story stays locked until then.";
      } else if (order.status === "pending") {
        feedback.textContent = "Pay this invoice from a Fiber wallet on this devnet, then check. The story stays locked until the seller’s node reports it Paid.";
      }
      if (order.status === "failed" || order.status === "expired") {
        var again = document.createElement("button");
        again.type = "button";
        again.className = "secondary";
        again.textContent = "Start another order";
        again.addEventListener("click", function () { startOrder(order.storyId, again); });
        actions.append(again);
        feedback.textContent = "This order did not unlock the story and its invoice can no longer be paid.";
      }
    }
    panel.append(feedback, actions);
    openSheet("Order");
  }

  function startOrder(id, button) {
    if (MODE !== "local") return;
    if (state.owned[id]) {
      openReader(id);
      return;
    }
    var existing = state.orders[id];
    if (existing && existing.status !== "failed" && existing.status !== "expired" && existing.status !== "paid") {
      orderView(existing);
      return;
    }
    button.disabled = true;
    say("Creating an invoice…");
    api("/api/orders", { method: "POST", body: { storyId: id } }).then(function (order) {
      rememberOrder(order);
      say(order.status === "paid" ? "Order already paid." : "Invoice created. The story stays locked until status is paid.");
      orderView(order);
    }).catch(function (err) {
      say(err.message);
      panel.replaceChildren();
      var title = document.createElement("h3");
      title.id = "dialog-title";
      title.className = "dialogtitle";
      title.textContent = "Order not created";
      var copy = document.createElement("p");
      copy.className = "note warn";
      copy.textContent = err.message + ". No entitlement was granted.";
      panel.append(title, copy);
      openSheet("Order");
    }).then(function () { button.disabled = false; });
  }

  function reconcile(id, button) {
    button.disabled = true;
    api("/api/orders/" + encodeURIComponent(id)).then(function (order) {
      rememberOrder(order);
      say(order.status === "paid" ? "Payment confirmed once." : "Checked. Status is " + order.status + ". Story remains locked.");
      orderView(order);
    }).catch(function (err) {
      say(err.message);
      button.disabled = false;
    });
  }

  function demoPay(id, button, wallet) {
    Array.prototype.forEach.call(panel.querySelectorAll("button"), function (el) { el.disabled = true; });
    say("Sending a Fiber payment from the local wallet…");
    api("/api/orders/" + encodeURIComponent(id) + "/pay", { method: "POST", body: { wallet: wallet } }).then(function (order) {
      rememberOrder(order);
      say(order.status === "paid" ? "Paid over Fiber. The story is unlocked." : "Payment " + order.status + ". The story remains locked.");
      orderView(order);
    }).catch(function (err) {
      say(err.message);
      reconcile(id, button);
    });
  }

  function renderNode(story, id) {
    var node = story.nodes && story.nodes[id];
    panel.replaceChildren();
    var badge = document.createElement("div");
    badge.className = "badge";
    badge.textContent = node && node.choices && node.choices.length ? "YOUR COPY" : "ENDING";
    var title = document.createElement("h3");
    title.id = "dialog-title";
    title.className = "dialogtitle";
    title.textContent = story.title;
    var copy = document.createElement("p");
    copy.className = "prose";
    copy.textContent = node ? node.text : "This page is missing from the story file.";
    panel.append(badge, title, copy);
    if (node && node.choices && node.choices.length) {
      node.choices.forEach(function (choice) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "choice";
        btn.textContent = choice.label;
        btn.addEventListener("click", function () {
          state.nodeId = choice.to;
          renderNode(story, choice.to);
        });
        panel.append(btn);
      });
    } else {
      var again = document.createElement("button");
      again.type = "button";
      again.className = "secondary";
      again.textContent = "Read again from the start";
      again.addEventListener("click", function () {
        state.nodeId = story.start;
        renderNode(story, story.start);
      });
      panel.append(again);
    }
    openSheet("Reader");
  }

  function openReader(id) {
    if (MODE !== "local") {
      openPreview(id);
      return;
    }
    if (!state.owned[id]) {
      say("This browser session does not own that story.");
      openPreview(id);
      return;
    }
    var cached = state.stories[id];
    if (cached) {
      state.playing = id;
      state.nodeId = cached.start;
      renderNode(cached, cached.start);
      return;
    }
    say("Fetching your copy…");
    api("/api/stories/" + encodeURIComponent(id)).then(function (story) {
      if (!story || !story.nodes || !story.start) throw new Error("Story file was incomplete");
      state.stories[id] = story;
      state.playing = id;
      state.nodeId = story.start;
      say("");
      renderNode(story, story.start);
    }).catch(function (err) {
      delete state.owned[id];
      renderBooks();
      say(err.message + " The story was not opened.");
    });
  }

  function loadSession() {
    if (MODE !== "local") {
      setModeLine();
      renderBooks();
      return;
    }
    api("/api/session").then(function (session) {
      applySession(session);
      say(state.demoWallets.length ? "Local demo wallets are available on this machine." : "Pay invoices from a Fiber wallet on this devnet, then check.");
    }).catch(function (err) {
      state.sessionKnown = false;
      state.outage = err.message + ". Purchases are unavailable. This is not a sample checkout.";
      setModeLine();
      renderBooks();
      say(state.outage);
    });
  }

  function showShelf() {
    sellerPanel.hidden = true;
    document.getElementById("shelf").hidden = false;
    shelfNav.classList.add("current");
    sellerNav.classList.remove("current");
    shelfTitle.textContent = MODE === "sample" ? "Static sample shelf" : "The bookshelf";
  }

  function showSeller() {
    document.getElementById("shelf").hidden = true;
    sellerPanel.hidden = false;
    sellerNav.classList.add("current");
    shelfNav.classList.remove("current");
    renderSeller();
  }

  function renderSeller(ledger, error) {
    sellerPanel.replaceChildren();
    var head = document.createElement("div");
    head.className = "sectionhead";
    var titles = document.createElement("div");
    var eye = document.createElement("div");
    eye.className = "eyebrow";
    eye.textContent = "Seller";
    var h = document.createElement("h2");
    h.textContent = "Desk";
    titles.append(eye, h);
    head.append(titles);
    sellerPanel.append(head);
    if (MODE === "sample") {
      var empty = document.createElement("p");
      empty.className = "note";
      empty.textContent = "The static sample has no ledger and no token field. Rows below come only from simulated checkouts you run in this tab, and every row is labeled.";
      sellerPanel.append(empty);
      sellerPanel.append(ledgerBlock("Simulated attempts", state.simulated, function (row) {
        return "SIMULATED · " + book(row.storyId).title + " · " + (row.outcome === "paid" ? "paid" : "failed, not unlocked");
      }, function () { return "No invoice, no payment, no receipt."; }));
      return;
    }
    var intro = document.createElement("p");
    intro.className = "note";
    intro.textContent = "Paste the seller token to load receipts and entitlements. The token stays in memory for this tab, is not shown again, and is not stored in the page.";
    var label = document.createElement("label");
    label.className = "field";
    label.textContent = "Seller token";
    var input = document.createElement("input");
    input.className = "input";
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Seller token");
    label.append(document.createElement("br"), input);
    var actions = document.createElement("div");
    actions.className = "actions";
    var open = document.createElement("button");
    open.type = "button";
    open.className = "primary";
    open.textContent = "Open ledger";
    var forget = document.createElement("button");
    forget.type = "button";
    forget.className = "secondary";
    forget.textContent = "Forget token";
    forget.hidden = !state.sellerToken;
    actions.append(open, forget);
    var msg = document.createElement("p");
    msg.className = "note" + (error ? " warn" : "");
    msg.textContent = error || (state.sellerToken ? "Token held in memory. It is not displayed." : "");
    sellerPanel.append(intro, label, actions, msg);
    open.addEventListener("click", function () {
      var token = input.value.trim();
      if (!token && !state.sellerToken) {
        msg.className = "note warn";
        msg.textContent = "Enter the seller token first.";
        return;
      }
      if (token) state.sellerToken = token;
      input.value = "";
      open.disabled = true;
      api("/api/seller/ledger", { headers: { authorization: "Bearer " + state.sellerToken } }).then(function (next) {
        renderSeller(next);
      }).catch(function (err) {
        renderSeller(null, err.message);
      });
    });
    forget.addEventListener("click", function () {
      state.sellerToken = "";
      renderSeller(null, "Token forgotten in this tab.");
    });
    if (!ledger) return;
    if (ledger.summary) {
      var total = document.createElement("p");
      total.className = "total";
      total.textContent = "Received " + shannons(ledger.summary.receivedShannons) + " across " + ledger.summary.paidOrders + (ledger.summary.paidOrders === 1 ? " paid order." : " paid orders.");
      sellerPanel.append(total);
    }
    sellerPanel.append(ledgerBlock("Orders", ledger.orders, function (order) {
      return (book(order.storyId) ? book(order.storyId).title : order.storyId) + " · " + statusLabel(order.status) + " · " + shannons(order.amountShannons);
    }, function (order) {
      return (order.settledAt || order.createdAt || "time not stated") + " · order " + (order.id || "no id") + " · hash " + String(order.paymentHash || "").slice(0, 18) + "… · " + (nodeLine(order) || "Not checked yet.") + (order.reason ? " " + order.reason : "");
    }));
    sellerPanel.append(ledgerBlock("Entitlements", ledger.entitlements, function (item) {
      return (book(item.storyId) ? book(item.storyId).title : item.storyId) + " · granted";
    }, function (item) {
      return (item.grantedAt || "time not stated") + " · order " + (item.orderId || "not stated");
    }));
  }

  function ledgerBlock(title, rows, primary, secondary) {
    var wrap = document.createElement("section");
    var h = document.createElement("h3");
    h.className = "ledgerhead";
    h.textContent = title;
    var list = document.createElement("ul");
    list.className = "rows";
    if (!rows || !rows.length) {
      var empty = document.createElement("li");
      empty.textContent = "None yet";
      list.append(empty);
    } else {
      rows.forEach(function (row) {
        var li = document.createElement("li");
        var strong = document.createElement("strong");
        strong.textContent = primary(row);
        var small = document.createElement("small");
        small.textContent = secondary(row);
        li.append(strong, small);
        list.append(li);
      });
    }
    wrap.append(h, list);
    return wrap;
  }

  document.getElementById("close").addEventListener("click", closeSheet);
  sheet.addEventListener("cancel", function () { panel.replaceChildren(); });
  shelfNav.addEventListener("click", showShelf);
  sellerNav.addEventListener("click", showSeller);
  restoreBtn.addEventListener("click", function () {
    if (MODE !== "local") {
      say("Static sample has no purchases to restore.");
      return;
    }
    restoreBtn.disabled = true;
    api("/api/session").then(function (session) {
      var count = applySession(session);
      say(count ? ("Restored " + count + (count === 1 ? " purchase." : " purchases.") + " Nothing was charged.") : "No purchases on this browser session.");
    }).catch(function (err) {
      state.outage = err.message + ". Restore did not unlock anything.";
      setModeLine();
      say(state.outage);
    }).then(function () { restoreBtn.disabled = false; });
  });

  function renderRecorded() {
    var host = document.getElementById("recorded");
    var run = window.POCKET_FOLIO_RECORDED;
    if (!host) return;
    host.replaceChildren();
    var head = document.createElement("div");
    head.className = "sectionhead";
    var titles = document.createElement("div");
    var eye = document.createElement("div");
    eye.className = "eyebrow";
    eye.textContent = "Evidence";
    var h = document.createElement("h2");
    h.textContent = "Recorded local run";
    titles.append(eye, h);
    head.append(titles);
    var badge = document.createElement("div");
    badge.className = "badge rec";
    badge.textContent = "RECORDED ON A LOCAL DEVNET · NOT LIVE";
    var intro = document.createElement("p");
    intro.className = "note";
    host.append(head, badge, intro);
    if (!run || !run.steps) {
      intro.textContent = "No recorded run is bundled with this copy of the page.";
      return;
    }
    intro.textContent = "Results of the real store paying real Fiber invoices between local devnet nodes, recorded " + String(run.recordedAt).slice(0, 10) + ". Test CKB only, no public network. The runbook reproduces it.";
    host.append(ledgerBlock("Checks that passed", run.steps, function (step) { return step.name.charAt(0).toUpperCase() + step.name.slice(1); }, function (step) {
      var facts = [];
      if (step.payerStatus) facts.push("paying wallet " + step.payerStatus);
      if (step.sellerInvoiceStatus) facts.push("seller invoice " + step.sellerInvoiceStatus);
      if (step.sellerChannelDeltaShannons) facts.push("seller channel " + (step.sellerChannelDeltaShannons === "0" ? "unchanged" : "+" + shannons(step.sellerChannelDeltaShannons)));
      if (step.storyStatus) facts.push(step.storyStatus === 200 ? "story opened" : "story refused");
      if (step.paymentHash) facts.push("hash " + step.paymentHash.slice(0, 18) + "…");
      return facts.join(" · ") || "passed";
    }));
    var links = window.POCKET_FOLIO_LINKS || {};
    Object.keys(links).forEach(function (label) {
      if (!/^https:\/\//.test(links[label])) return;
      var a = document.createElement("a");
      a.className = "outlink";
      a.href = links[label];
      a.rel = "noopener";
      a.textContent = label;
      host.append(a);
    });
  }

  var sampleLink = document.getElementById("sample-link");
  if (MODE === "sample") {
    sampleLink.hidden = true;
    restoreBtn.hidden = true;
    renderRecorded();
  } else {
    sampleLink.textContent = "Static sample is a separate page";
    sampleLink.href = "sample.html";
  }

  showShelf();
  setModeLine();
  renderBooks();
  loadSession();
})();
