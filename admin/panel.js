(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const STORE_KEY = "barber-admin-local-v1";
  const HISTORY_CLEANUP_KEY = "barber-admin-history-cleanup-v1";
  const today = startOfDay(new Date());
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const monthLimit = new Date(today.getFullYear(), today.getMonth() + 12, 1);
  const monthNames = ["styczeń", "luty", "marzec", "kwiecień", "maj", "czerwiec", "lipiec", "sierpień", "wrzesień", "październik", "listopad", "grudzień"];
  const weekdayNames = ["Pon", "Wt", "Śr", "Czw", "Pt", "Sob", "Ndz"];
  const weekdayLong = ["Poniedziałek", "Wtorek", "Środa", "Czwartek", "Piątek", "Sobota", "Niedziela"];

  function startOfDay(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()); }
  function dateKey(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
  function fromKey(value) { const [y, m, d] = value.split("-").map(Number); return new Date(y, m - 1, d); }
  function addDays(date, count) { const result = new Date(date); result.setDate(result.getDate() + count); return result; }
  function mondayOf(date) { const result = startOfDay(date); result.setDate(result.getDate() - (result.getDay() + 6) % 7); return result; }
  function monthIndex(date) { return date.getFullYear() * 12 + date.getMonth(); }
  function formatDate(date, options = {}) { return new Intl.DateTimeFormat("pl-PL", options).format(date); }
  function minutesOf(value) { const [h, m] = value.split(":").map(Number); return h * 60 + m; }
  function timeString(minutes) { return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`; }
  function durationOf(event) { return Math.max(0, minutesOf(event.end) - minutesOf(event.start)); }
  function safeDate(value) { return value ? fromKey(value) : today; }
  function makeId() { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
  function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]); }

  let supabase = null;
  let adminUser = null;
  let customerRows = [];

  function authMessage(message, success = false) {
    const host = $("#admin-auth-message");
    host.textContent = message || "";
    host.classList.toggle("success", success);
  }

  function showLogin(message) {
    document.body.classList.add("auth-pending");
    $("#admin-auth-loading").hidden = true;
    $("#admin-login").hidden = false;
    if (message) authMessage(message);
  }

  function formatTime(value) { return String(value || "").slice(0, 5); }

  function adminEventFromRow(row) {
    const start = row.all_day ? "00:00" : formatTime(row.start_time);
    const end = row.all_day ? "23:59" : formatTime(row.end_time);
    return {
      id: row.id, remoteId: row.id, type: "other", status: "confirmed",
      closure: row.kind === "closure", allDay: row.all_day,
      date: row.event_date, dateEnd: row.end_date, start, end,
      name: row.title, service: row.kind === "closure" ? "Zamknięcie salonu" : "Wydarzenie własne",
      createdAt: Date.parse(row.created_at) || Date.now()
    };
  }

  async function requireAdmin() {
    const { data, error } = await supabase.rpc("is_barber_admin");
    if (error) throw error;
    return data === true;
  }

  async function loadRemoteState() {
    const [bookings, calendarEvents, activity, services] = await Promise.all([
      supabase.from("barber_bookings").select("id,guest_name,guest_phone,booking_date,booking_time,duration_minutes,price_pln,services,status,created_at,updated_at").order("booking_date").order("booking_time"),
      supabase.from("barber_admin_events").select("id,kind,title,event_date,end_date,start_time,end_time,all_day,created_at").order("event_date"),
      supabase.from("barber_admin_activity").select("id,event_id,type,name,event_date,end_date,start_time,end_time,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("barber_services").select("id,name,duration_minutes,price_pln,active").order("id")
    ]);
    for (const result of [bookings, calendarEvents, activity, services]) if (result.error) throw result.error;

    const remoteRows = [];
    for (const source of calendarEvents.data || []) {
      const event = adminEventFromRow(source);
      if (event.closure && !event.allDay && event.dateEnd > event.date) {
        for (let date = fromKey(event.date); dateKey(date) <= event.dateEnd; date = addDays(date, 1)) {
          remoteRows.push({ ...event, id: `${event.id}-${dateKey(date)}`, remoteId: event.id, date: dateKey(date) });
        }
      } else remoteRows.push(event);
    }
    const daysOff = [];
    for (const row of remoteRows.filter((event) => event.closure && event.allDay)) {
      daysOff.push({ id: row.id, remoteId: row.id, date: row.date, dateEnd: row.dateEnd, note: row.name });
    }
    const visits = (bookings.data || []).filter((row) => row.status !== "cancelled").map((row) => {
      const start = formatTime(row.booking_time);
      const end = timeString(minutesOf(start) + Number(row.duration_minutes));
      const serviceNames = Array.isArray(row.services) ? row.services.map((item) => item.name).join(", ") : "Usługi";
      return {
        id: row.id, remoteId: row.id, type: "visit", status: row.status,
        date: row.booking_date, start, end, name: row.guest_name,
        phone: row.guest_phone, price: row.price_pln, service: serviceNames,
        serviceIds: Array.isArray(row.services) ? row.services.map((item) => item.id) : [],
        createdAt: Date.parse(row.created_at) || Date.now()
      };
    });
    const remoteActivity = (activity.data || []).map((row) => ({
      id: row.id, eventId: row.event_id, type: row.type, name: row.name,
      date: row.event_date, dateEnd: row.end_date,
      start: row.start_time ? formatTime(row.start_time) : "",
      end: row.end_time ? formatTime(row.end_time) : "",
      createdAt: Date.parse(row.created_at) || Date.now()
    }));
    const defaults = sampleData();
    state = {
      ...defaults,
      events: [...visits, ...remoteRows.filter((event) => !event.allDay)],
      activity: remoteActivity,
      services: (services.data || []).map((row) => ({ id: row.id, name: row.name, price: row.price_pln, duration: row.duration_minutes, active: row.active })),
      daysOff
    };
    renderAll();
  }

  async function showAdminApp(user) {
    adminUser = user;
    $("#admin-auth-loading").hidden = true;
    $("#admin-login").hidden = true;
    document.body.classList.remove("auth-pending");
    try {
      await loadRemoteState();
      if (!window.barberAdminRefreshTimer) {
        window.barberAdminRefreshTimer = window.setInterval(() => {
          if (document.visibilityState === "visible" && adminUser) loadRemoteState().catch((error) => showToast(error.message || "Nie udało się odświeżyć kalendarza."));
        }, 25000);
      }
    } catch (error) {
      await supabase.auth.signOut();
      adminUser = null;
      showLogin(error.message || "Nie udało się pobrać danych salonu.");
    }
  }

  async function initAdminAuth() {
    try {
      const { getSupabase } = await import("../supabase-client.js");
      supabase = await getSupabase();
      if (!supabase) throw new Error("Brakuje konfiguracji połączenia z Supabase.");

      $("#admin-login-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        authMessage("Sprawdzam dane logowania…", true);
        const email = $("#admin-email").value.trim().toLowerCase();
        const password = $("#admin-password").value;
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) {
          if (error.code === "invalid_credentials" || /invalid login credentials/i.test(error.message || "")) {
            $("#admin-password").value = "";
            authMessage("Nieprawidłowy e-mail lub hasło. Jeśli hasło uzupełniło się automatycznie, wpisz aktualne ręcznie.");
          } else authMessage(error.message);
          return;
        }
        try {
          if (!(await requireAdmin())) throw new Error("To konto nie ma dostępu do panelu barbera.");
          authMessage("");
          await showAdminApp(data.user);
        } catch (checkError) {
          await supabase.auth.signOut();
          authMessage(checkError.message || "Nie udało się potwierdzić uprawnień.");
        }
      });
      $("#admin-signup").addEventListener("click", async () => {
        const email = $("#admin-email").value.trim().toLowerCase();
        const password = $("#admin-password").value;
        if (email !== "zagrodowybarber@gmail.com") { authMessage("Panel może utworzyć konto tylko dla zatwierdzonego adresu barbera."); return; }
        if (password.length < 8) { authMessage("Ustaw hasło o długości co najmniej 8 znaków."); return; }
        authMessage("Tworzę konto. Sprawdź pocztę, jeśli Supabase poprosi o potwierdzenie adresu…", true);
        const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: window.location.href } });
        if (error) { authMessage(error.message); return; }
        if (data.session && data.user) {
          try {
            if (!(await requireAdmin())) throw new Error("Konto utworzono, ale nie uzyskało uprawnień panelu.");
            authMessage("");
            await showAdminApp(data.user);
          } catch (checkError) {
            await supabase.auth.signOut();
            authMessage(data.user.email_confirmed_at ? checkError.message : "Konto utworzone. Potwierdź adres w e-mailu od Supabase, a potem zaloguj się tutaj.", !data.user.email_confirmed_at);
          }
        } else {
          authMessage("Konto utworzone. Potwierdź e-mail w wiadomości od Supabase, a potem zaloguj się tutaj.", true);
        }
      });
      $("#admin-signout").addEventListener("click", async () => {
        await supabase.auth.signOut();
        adminUser = null;
        showLogin();
      });

      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        try {
          if (!(await requireAdmin())) throw new Error("To konto nie ma dostępu do panelu barbera.");
          await showAdminApp(session.user);
        } catch (error) {
          await supabase.auth.signOut();
          showLogin(error.message);
        }
      } else {
        showLogin();
      }
    } catch (error) {
      showLogin(error.message || "Nie udało się połączyć z Supabase.");
    }
  }

  function sampleData() {
    const day1 = dateKey(today), day2 = dateKey(addDays(today, 1)), day4 = dateKey(addDays(today, 3));
    const events = [
      { id: "demo-a", type: "visit", status: "confirmed", date: day1, start: "10:30", end: "11:10", name: "Jan Testowy", service: "Strzyżenie włosów", createdAt: Date.now() - 12 * 60000 },
      { id: "demo-b", type: "visit", status: "confirmed", date: day1, start: "12:00", end: "12:30", name: "Michał Testowy", service: "Strzyżenie brody", createdAt: Date.now() - 44 * 60000 },
      { id: "demo-c", type: "visit", status: "confirmed", date: day2, start: "14:00", end: "15:00", name: "Adam Testowy", service: "Strzyżenie combo", createdAt: Date.now() - 2 * 3600000 },
      { id: "demo-d", type: "visit", status: "confirmed", date: day4, start: "11:00", end: "11:30", name: "Kamil Testowy", service: "Depilacja nosa woskiem", createdAt: Date.now() - 5 * 3600000 },
      { id: "demo-f", type: "other", status: "confirmed", date: day4, start: "16:00", end: "17:00", name: "Przerwa", service: "" }
    ];
    return {
      events,
      activity: [],
      services: [
        { name: "Strzyżenie włosów", price: 70, duration: 40, active: true },
        { name: "Strzyżenie brody", price: 50, duration: 25, active: true },
        { name: "Strzyżenie combo", price: 120, duration: 60, active: true },
        { name: "Regulacja brwi", price: 10, duration: 5, active: true },
        { name: "Golenie", price: 40, duration: 10, active: true },
        { name: "Mycie głowy", price: 10, duration: 5, active: true },
        { name: "Depilacja nosa woskiem", price: 10, duration: 5, active: true }
      ],
      hours: weekdayLong.map((name, index) => ({ name, open: index < 6, start: "10:00", end: index === 5 ? "16:30" : "19:00" })),
      daysOff: [],
      content: { heading: "Barber Zagrodowy", description: "Umów wizytę w salonie." },
      gallery: ["../assets/salon-1.jfif", "../assets/salon-2.jfif", "../assets/salon-3.jfif", "../assets/salon-4.jfif"]
    };
  }

  function readState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY));
      let result;
      if (saved && Array.isArray(saved.events) && Array.isArray(saved.services)) {
        result = { ...sampleData(), ...saved };
        const cancelledVisits = new Map(result.events.filter((event) => event.type === "visit" && event.status === "cancelled").map((event) => [event.id, event]));
        if (cancelledVisits.size) {
          result.activity = result.activity.flatMap((item) => {
            const cancelled = cancelledVisits.get(item.eventId);
            if (!cancelled) return [item];
            if (item.type !== "cancelled") return [];
            return [{ ...item, eventId: null, name: item.name || cancelled.name, date: item.date || cancelled.date, start: item.start || cancelled.start, end: item.end || cancelled.end }];
          });
        }
        result.events = result.events.map((event) => event.status === "pending" ? { ...event, status: "confirmed" } : event);
        result.events = result.events.filter((event) => !(event.type === "visit" && event.status === "cancelled"));
      } else result = sampleData();
      if (!localStorage.getItem(HISTORY_CLEANUP_KEY)) {
        result.activity = [];
        localStorage.setItem(STORE_KEY, JSON.stringify(result));
        localStorage.setItem(HISTORY_CLEANUP_KEY, "done");
      }
      return result;
    } catch { /* start with a fresh local preview */ }
    return sampleData();
  }

  let state = readState();
  let selectedDate = today;
  let hasSelectedCalendarDate = false;
  let visibleMonth = monthStart;
  let selectedEventId = null;
  let pendingCancelEventId = null;
  let toastTimer = 0;
  let wheels = new Map();

  function saveState(message) {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    renderAll();
    if (message) showToast(message);
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2400);
  }

  function renderCustomers() {
    const list = $("#customers-list");
    const empty = $("#customers-empty");
    const error = $("#customers-error");
    const rows = customerRows.map((customer) => {
      const nameParts = String(customer.full_name || "").trim().split(/\s+/).filter(Boolean);
      const firstName = nameParts.shift() || "—";
      const lastName = nameParts.join(" ") || "—";
      return `<tr><td>${escapeHtml(firstName)}</td><td>${escapeHtml(lastName)}</td><td>${escapeHtml(customer.phone || "—")}</td><td>${escapeHtml(customer.email || "—")}</td></tr>`;
    });
    list.innerHTML = rows.join("");
    $("#customers-count").textContent = `Liczba klientów: ${customerRows.length}`;
    empty.hidden = customerRows.length > 0;
    error.hidden = true;
    $("#customers-table-wrap").hidden = false;
  }

  async function loadCustomers() {
    const list = $("#customers-list");
    const count = $("#customers-count");
    const empty = $("#customers-empty");
    const errorMessage = $("#customers-error");
    count.textContent = "Pobieram listę klientów…";
    list.innerHTML = "";
    empty.hidden = true;
    errorMessage.hidden = true;
    $("#customers-table-wrap").hidden = false;
    try {
      const { data, error } = await supabase.rpc("admin_list_customers");
      if (error) throw error;
      customerRows = Array.isArray(data) ? data : [];
      renderCustomers();
    } catch (_) {
      count.textContent = "";
      $("#customers-table-wrap").hidden = true;
      errorMessage.hidden = false;
    }
  }

  function setPage(page) {
    $$(".page").forEach((element) => element.classList.toggle("active", element.id === `page-${page}`));
    $$(".nav-link").forEach((element) => element.classList.toggle("active", element.dataset.page === page));
    const selected = $(`#page-${page}`);
    const title = selected?.dataset.title || "Pulpit";
    $("#page-title").textContent = title;
    $("#crumb-current").textContent = title.toLocaleUpperCase("pl-PL");
    if (page === "calendar") renderCalendar();
    if (page === "events") renderClosures();
    if (page === "customers") loadCustomers();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function currentEvents(date, includeCancelled = true) {
    const key = typeof date === "string" ? date : dateKey(date);
    return state.events.filter((event) => event.date === key && (includeCancelled || event.status !== "cancelled"))
      .sort((a, b) => a.start.localeCompare(b.start));
  }

  function isClosed(date) {
    const key = dateKey(date);
    return date.getDay() === 0 || state.daysOff.some((item) => item.date <= key && (item.dateEnd || item.date) >= key);
  }

  function isOnlineBookable(date) {
    const maxDate = new Date(today.getFullYear(), today.getMonth() + 2, 0);
    return date >= today && date <= maxDate && !isClosed(date);
  }

  function preferredDateForMonth(month) {
    const first = new Date(month.getFullYear(), month.getMonth(), 1);
    const end = new Date(month.getFullYear(), month.getMonth() + 1, 0);
    const appointment = state.events
      .filter((event) => event.status !== "cancelled" && fromKey(event.date) >= first && fromKey(event.date) <= end)
      .sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`))[0];
    if (appointment) return fromKey(appointment.date);
    const cursor = first < today ? today : first;
    for (let day = cursor.getDate(); day <= end.getDate(); day += 1) {
      const candidate = new Date(month.getFullYear(), month.getMonth(), day);
      if (!isClosed(candidate)) return candidate;
    }
    return first;
  }

  function activityCopy(item) {
    if (item.type === "new") return { icon: "+", title: "Nowa rezerwacja" };
    if (item.type === "cancelled") return { icon: "×", title: "Anulowana rezerwacja" };
    if (item.type === "rescheduled") return { icon: "↻", title: "Zmiana terminu" };
    if (item.type === "closure_added") return { icon: "◷", title: "Dodane zamknięcie" };
    if (item.type === "closure_removed") return { icon: "×", title: "Usunięte zamknięcie" };
    if (item.type === "other_removed") return { icon: "×", title: "Usunięte wydarzenie" };
    return { icon: "•", title: "Dodane wydarzenie" };
  }

  function renderActivity() {
    const host = $("#activity-list");
    host.replaceChildren();
    const items = [...state.activity].sort((a, b) => b.createdAt - a.createdAt).slice(0, 8);
    if (!items.length) { host.innerHTML = '<div class="empty-state">Nie ma jeszcze żadnych aktualizacji.</div>'; return; }
    items.forEach((item) => {
      const event = state.events.find((entry) => entry.id === item.eventId || entry.remoteId === item.eventId);
      const copy = activityCopy(item);
      const button = document.createElement("article");
      button.className = "activity-item";
      const name = event?.name || item.name || "Usunięte wydarzenie";
      const eventDate = event?.date || item.date;
      const rangeEnd = item.dateEnd || event?.dateEnd;
      const dateRange = eventDate ? (rangeEnd && rangeEnd !== eventDate ? `${formatDate(fromKey(eventDate), { day: "numeric", month: "long" })}–${formatDate(fromKey(rangeEnd), { day: "numeric", month: "long" })}` : formatDate(fromKey(eventDate), { day: "numeric", month: "long" })) : "";
      const timeRange = event ? `${event.start}–${event.end}` : item.start ? `${item.start}–${item.end}` : eventDate ? "Cały dzień" : "";
      button.innerHTML = `<span class="activity-icon ${item.type}" aria-hidden="true">${copy.icon}</span><span class="activity-copy"><strong class="activity-title">${escapeHtml(copy.title)}</strong><span class="activity-name-row"><button class="activity-open-details" type="button" ${event ? "" : "disabled"}>${escapeHtml(name)}</button>${eventDate ? '<button class="activity-calendar-link" type="button">Kalendarz <span aria-hidden="true">→</span></button>' : ""}</span><span class="activity-details"><span class="activity-date">${escapeHtml(dateRange || (eventDate ? "" : "Wpis nie jest już w kalendarzu"))}</span>${timeRange ? `<span class="activity-time">${escapeHtml(timeRange)}</span>` : ""}</span><time class="activity-meta">${timeAgo(item.createdAt)}</time></span>`;
      button.addEventListener("click", (click) => {
        if (click.target.closest("button")) return;
        if (event) openDetails(event.id);
      });
      $(".activity-open-details", button)?.addEventListener("click", () => event && openDetails(event.id));
      $(".activity-calendar-link", button)?.addEventListener("click", () => openEventFromActivity(event?.id || item.eventId, item.date));
      host.append(button);
    });
  }

  function timeAgo(timestamp) {
    const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    if (minutes < 1) return "teraz";
    if (minutes < 60) return `${minutes} min temu`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} godz. temu`;
    return `${Math.floor(hours / 24)} dni temu`;
  }

  function renderMonth() {
    const grid = $("#month-grid");
    grid.replaceChildren();
    $("#month-label").textContent = `${monthNames[visibleMonth.getMonth()]} ${visibleMonth.getFullYear()}`;
    $("#month-back-label").textContent = `${monthNames[visibleMonth.getMonth()]} ${visibleMonth.getFullYear()}`;
    const first = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1);
    const count = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 0).getDate();
    const offset = (first.getDay() + 6) % 7;
    for (let i = 0; i < offset; i += 1) { const blank = document.createElement("span"); blank.className = "day-cell outside"; grid.append(blank); }
    for (let day = 1; day <= count; day += 1) {
      const date = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), day);
      const key = dateKey(date);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `day-cell ${isOnlineBookable(date) ? "available" : "closed"}${hasSelectedCalendarDate && key === dateKey(selectedDate) ? " selected" : ""}${key === dateKey(today) ? " today" : ""}`;
      button.textContent = String(day);
      button.dataset.date = key;
      button.setAttribute("aria-label", `${formatDate(date, { weekday: "long", day: "numeric", month: "long" })}${isOnlineBookable(date) ? ", rezerwacje otwarte" : ", rezerwacje online niedostępne"}`);
      button.addEventListener("click", () => selectDate(date));
      grid.append(button);
    }
    const current = monthIndex(visibleMonth), firstIndex = monthIndex(monthStart), lastIndex = monthIndex(monthLimit) - 1;
    $("#month-prev").disabled = current <= firstIndex;
    $("#month-next").disabled = current >= lastIndex;
  }

  function renderWeek() {
    const strip = $("#week-strip");
    strip.replaceChildren();
    const monday = mondayOf(selectedDate);
    for (let i = 0; i < 7; i += 1) {
      const date = addDays(monday, i), key = dateKey(date);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `week-day${key === dateKey(selectedDate) ? " selected" : ""}${currentEvents(date, false).length ? " has-events" : ""}`;
      button.innerHTML = `<span>${weekdayNames[i]}</span><strong>${date.getDate()}</strong>`;
      button.setAttribute("aria-label", formatDate(date, { weekday: "long", day: "numeric", month: "long" }));
      button.addEventListener("click", () => selectDate(date));
      strip.append(button);
    }
    $("#selected-date-label").textContent = formatDate(selectedDate, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  }

  function renderDayEvents() {
    const host = $("#day-events");
    host.replaceChildren();
    const rows = currentEvents(selectedDate); const scheduleRows = [...rows, { id: "daily-lunch-break", type: "other", status: "confirmed", date: dateKey(selectedDate), start: "12:00", end: "13:00", name: "Przerwa", service: "Stała przerwa", fixedBreak: true }].sort((a, b) => a.start.localeCompare(b.start));
    const countLabel = `${rows.length} ${rows.length === 1 ? "wydarzenie" : rows.length > 1 && rows.length < 5 ? "wydarzenia" : "wydarzeń"}`;
    $("#agenda-count").textContent = isClosed(selectedDate) ? `Salon zamknięty · ${countLabel}` : countLabel;
    const minuteScale = 1.65;
    const weekday = (selectedDate.getDay() + 6) % 7;
    const hours = state.hours[weekday];
    const firstEvent = scheduleRows.length ? Math.min(...scheduleRows.map((event) => minutesOf(event.start))) : Infinity;
    const lastEvent = scheduleRows.length ? Math.max(...scheduleRows.map((event) => minutesOf(event.end))) : -Infinity;
    const rawStart = Math.min(hours?.start ? minutesOf(hours.start) : 10 * 60, firstEvent);
    const rawEnd = Math.max(hours?.end ? minutesOf(hours.end) : 19 * 60, lastEvent);
    const startMinute = Math.floor(rawStart / 60) * 60;
    const endMinute = Math.ceil(rawEnd / 60) * 60;
    const height = Math.max(120, (endMinute - startMinute) * minuteScale);
    const schedule = document.createElement("div"); schedule.className = "day-schedule";
    const axis = document.createElement("div"); axis.className = "schedule-axis"; axis.style.height = `${height}px`;
    const track = document.createElement("div"); track.className = "schedule-track"; track.style.height = `${height}px`;
    for (let minute = startMinute; minute <= endMinute; minute += 60) {
      const tick = document.createElement("span"); tick.className = "schedule-hour"; tick.textContent = timeString(minute);
      tick.style.top = `${(minute - startMinute) * minuteScale}px`; axis.append(tick);
      const line = document.createElement("span"); line.className = "schedule-hour-line"; line.style.top = `${(minute - startMinute) * minuteScale}px`; track.append(line);
    }
    const busyRows = scheduleRows.filter((event) => event.status !== "cancelled");
    for (let index = 0; index < busyRows.length - 1; index += 1) {
      const current = busyRows[index], next = busyRows[index + 1];
      const gapStart = minutesOf(current.end), gapEnd = minutesOf(next.start), gap = gapEnd - gapStart;
      if (gap <= 0) continue;
      const free = document.createElement("div"); free.className = `timeline-free${gap >= 30 ? " labeled" : ""}`;
      free.style.top = `${(gapStart - startMinute) * minuteScale}px`;
      free.style.height = `${gap * minuteScale}px`;
      if (gap >= 30) free.innerHTML = `<span>Wolny czas</span><small>${timeString(gapStart)}–${timeString(gapEnd)} · ${gap} min</small>`;
      track.append(free);
    }
    scheduleRows.forEach((event) => {
      const duration = durationOf(event);
      const button = document.createElement("button"); button.type = "button";
      button.className = `timeline-event${event.type === "other" ? " other" : ""}${event.status === "cancelled" ? " cancelled" : ""}${duration < 35 ? " compact" : ""}`;
      button.style.top = `${(minutesOf(event.start) - startMinute) * minuteScale}px`;
      button.style.height = `${Math.max(duration * minuteScale, 28)}px`;
      button.innerHTML = `<span class="timeline-event-time">${escapeHtml(event.start)}–${escapeHtml(event.end)}</span><strong class="timeline-event-title">${escapeHtml(event.name)}</strong>${duration >= 40 ? `<small>${escapeHtml(event.service || "Wydarzenie własne")}</small>` : ""}`;
      if (event.fixedBreak) button.disabled = true; else button.addEventListener("click", () => openDetails(event.id)); track.append(button);
    });
    schedule.append(axis, track); host.className = "day-events day-timeline"; host.append(schedule);
  }

  function renderCalendar() {
    $(".calendar-layout").classList.toggle("has-selection", hasSelectedCalendarDate);
    $(".month-select").hidden = hasSelectedCalendarDate;
    $("#month-back").hidden = !hasSelectedCalendarDate;
    $(".month-panel").hidden = hasSelectedCalendarDate;
    $(".agenda-panel").hidden = !hasSelectedCalendarDate;
    $("#add-visit-calendar").hidden = !hasSelectedCalendarDate;
    renderMonth(); renderWeek(); renderDayEvents();
  }

  function selectDate(date) {
    selectedDate = startOfDay(date);
    hasSelectedCalendarDate = true;
    visibleMonth = new Date(date.getFullYear(), date.getMonth(), 1);
    renderCalendar();
  }

  function openEventFromActivity(id, fallbackDate = null) {
    const event = state.events.find((entry) => entry.id === id || entry.remoteId === id);
    const date = event?.date || fallbackDate;
    if (!date) { showToast("Ten wpis nie ma już daty w kalendarzu."); return; }
    selectDate(fromKey(date));
    setPage("calendar");
    if (event) openDetails(event.id);
  }

  function openDetails(id) {
    const event = state.events.find((entry) => entry.id === id);
    if (!event) return;
    selectedEventId = id;
    $("#detail-type-label").textContent = event.type === "visit" ? "REZERWACJA" : "INNE WYDARZENIE";
    $("#detail-title").textContent = event.name;
    const body = $("#detail-body");
    body.replaceChildren();
    const values = [
      ...(event.type === "visit" ? [["Klient", event.name], ...(event.phone ? [["Telefon", event.phone]] : [])] : [["Status", event.status === "cancelled" ? "Anulowane" : "Zaplanowane"]]),
      ["Data", formatDate(fromKey(event.date), { weekday: "long", day: "numeric", month: "long", year: "numeric" })],
      ["Godzina", `${event.start}–${event.end}`],
      ["Czas trwania", `${durationOf(event)} minut`],
      ...(event.type === "visit" ? [["Usługa", event.service], ...(event.price != null ? [["Cena", `${event.price} zł`]] : [])] : [["Opis", event.service || "—"]])
    ];
    values.forEach(([label, value]) => {
      const line = document.createElement("div"); line.className = "detail-line";
      const left = document.createElement("span"), right = document.createElement("strong"); left.textContent = label; right.textContent = value; line.append(left, right); body.append(line);
    });
    const actions = $("#detail-actions"); actions.replaceChildren();
    const changeGroup = $("#change-action-group");
    const changeToggle = $("#change-toggle");
    const changeActions = $("#change-actions");
    changeGroup.hidden = true;
    changeActions.replaceChildren();
    changeActions.hidden = true;
    changeToggle.setAttribute("aria-expanded", "false");
    $("#reschedule-form").hidden = true;
    if (event.type === "visit" && ["pending", "confirmed"].includes(event.status)) {
      changeGroup.hidden = false;
      const changeDate = document.createElement("button"); changeDate.type = "button"; changeDate.textContent = "Zmień termin"; changeDate.addEventListener("click", () => showReschedule(event)); changeActions.append(changeDate);
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "danger"; cancel.textContent = "Anuluj rezerwację"; cancel.addEventListener("click", () => cancelEvent(event)); changeActions.append(cancel);
    }
    if (event.type !== "visit") {
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "detail-delete"; remove.textContent = "Usuń wydarzenie"; remove.addEventListener("click", () => deleteEvent(event)); actions.append(remove);
    }
    $("#detail-modal").showModal();
  }

  async function removeRemoteAdminEvent(id, successMessage = "Usunięto wydarzenie.") {
    if (!id) return;
    const { error } = await supabase.from("barber_admin_events").delete().eq("id", id);
    if (error) { showToast(error.message || "Nie udało się usunąć wydarzenia."); return; }
    $("#detail-modal")?.close();
    try { await loadRemoteState(); showToast(successMessage); }
    catch (loadError) { showToast(loadError.message || "Zapisano zmianę, ale nie udało się odświeżyć kalendarza."); }
  }

  function deleteEvent(event) {
    if (!window.confirm(`Czy na pewno usunąć wydarzenie „${event.name}”? Zniknie z kalendarza i listy aktualizacji.`)) return;
    removeRemoteAdminEvent(event.remoteId || event.id);
  }

  function showReschedule(event) {
    const form = $("#reschedule-form");
    form.hidden = false;
    $("#reschedule-date").value = event.date;
    mountWheel("reschedule-start", event.start);
    mountWheel("reschedule-end", event.end);
    $("#reschedule-error").textContent = "";
  }

  function cancelEvent(event) {
    if (event.status === "cancelled") return;
    pendingCancelEventId = event.id;
    $("#cancel-confirm-copy").textContent = `${event.name} · ${formatDate(fromKey(event.date), { day: "numeric", month: "long" })}, ${event.start}–${event.end}. Po anulowaniu wizyta zniknie z kalendarza.`;
    $("#cancel-confirm-modal").showModal();
  }

  async function confirmCancelEvent() {
    const event = state.events.find((entry) => entry.id === pendingCancelEventId);
    if (!event) { $("#cancel-confirm-modal").close(); return; }
    const { error } = await supabase.rpc("admin_cancel_barber_booking", { p_booking_id: event.remoteId || event.id });
    if (error) { showToast(error.message || "Nie udało się anulować rezerwacji."); return; }
    pendingCancelEventId = null;
    $("#cancel-confirm-modal").close();
    $("#detail-modal").close();
    await loadRemoteState();
    showToast("Rezerwacja anulowana i usunięta z kalendarza.");
  }

  function renderServices() {
    const host = $("#service-list"); host.replaceChildren();
    if (!state.services.length) { host.innerHTML = '<div class="empty-state">Lista usług jest pusta. Dodaj pierwszą pozycję.</div>'; return; }
    state.services.forEach((service, index) => {
      const row = document.createElement("div"); row.className = "service-row";
      row.innerHTML = `<label class="service-name-field"><span>Usługa</span><input aria-label="Nazwa usługi" data-field="name" value="${escapeHtml(service.name)}"></label><label class="service-value-field"><span>Cena</span><span class="service-input-unit"><input type="number" min="0" step="1" data-field="price" value="${Number(service.price) || 0}" aria-label="Cena w zł"><small>zł</small></span></label><label class="service-value-field"><span>Czas</span><span class="service-input-unit"><input type="number" min="0" step="5" data-field="duration" value="${Number(service.duration) || 0}" aria-label="Czas w minutach"><small>min</small></span></label><label class="service-toggle"><input class="service-enabled" type="checkbox" data-field="active" ${service.active ? "checked" : ""} aria-label="Usługa aktywna"><span>Aktywna</span></label><button class="service-delete" type="button" aria-label="Usuń usługę">Usuń</button>`;
      $$('[data-field]', row).forEach((input) => input.addEventListener("change", () => {
        const key = input.dataset.field;
        service[key] = key === "active" ? input.checked : key === "name" ? input.value.trim() : Number(input.value);
        saveState("Zapisano usługę.");
      }));
      $(".service-delete", row).addEventListener("click", () => { state.services.splice(index, 1); saveState("Usunięto usługę z lokalnej listy."); });
      host.append(row);
    });
  }

  function renderClosures() {
    const host = $("#closures-list");
    host.replaceChildren();
    const rows = [
      ...state.daysOff.map((item) => ({ ...item, allDay: true, name: item.note || "Zamknięcie salonu" })),
      ...state.events.filter((item) => item.type === "other" && item.closure).map((item) => ({ ...item, allDay: false, name: item.name }))
    ].sort((a, b) => a.date.localeCompare(b.date) || (a.start || "").localeCompare(b.start || ""));
    if (!rows.length) { host.innerHTML = '<div class="empty-state">Nie zaplanowano jeszcze żadnych zamknięć.</div>'; return; }
    rows.forEach((item) => {
      const row = document.createElement("div"); row.className = "dayoff-row closure-row";
      const time = item.allDay ? "Cały dzień" : `${item.start}–${item.end}`;
      const dateLabel = item.dateEnd && item.dateEnd !== item.date
        ? `${formatDate(fromKey(item.date), { day: "numeric", month: "long" })}–${formatDate(fromKey(item.dateEnd), { day: "numeric", month: "long", year: "numeric" })}`
        : formatDate(fromKey(item.date), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
      row.innerHTML = `<span><strong>${escapeHtml(dateLabel)}</strong><small>${escapeHtml(item.name)} · ${time}</small></span><button class="dayoff-remove" type="button" aria-label="Usuń zamknięcie">Usuń</button>`;
      $("button", row).addEventListener("click", () => {
        if (!window.confirm(`Usunąć zamknięcie z dnia ${formatDate(fromKey(item.date), { day: "numeric", month: "long" })}?`)) return;
        removeRemoteAdminEvent(item.remoteId || item.id);
      });
      host.append(row);
    });
  }

  function renderContent() {
    $("#content-heading").value = state.content.heading;
    $("#content-description").value = state.content.description;
    const host = $("#admin-gallery"); host.replaceChildren();
    state.gallery.forEach((source, index) => {
      const card = document.createElement("div"); card.className = "gallery-item";
      const img = document.createElement("img"); img.src = source; img.alt = `Zdjęcie salonu ${index + 1}`;
      const label = document.createElement("label"); label.textContent = `Zdjęcie ${index + 1}`;
      const input = document.createElement("input"); input.type = "file"; input.accept = "image/*"; input.setAttribute("aria-label", `Zmień zdjęcie ${index + 1}`);
      input.addEventListener("change", () => {
        const file = input.files?.[0]; if (!file) return;
        if (file.size > 1024 * 1024) { showToast("Wybierz zdjęcie do 1 MB, aby zmieściło się w lokalnym podglądzie."); input.value = ""; return; }
        const reader = new FileReader();
        reader.onload = () => { state.gallery[index] = String(reader.result); img.src = state.gallery[index]; saveState("Zmieniono zdjęcie w lokalnym podglądzie."); };
        reader.readAsDataURL(file);
      });
      label.append(input); card.append(img, label); host.append(card);
    });
  }

  function selectedManualServices() {
    const selectedIds = new Set($(".service-choice.is-selected", $("#event-services")).map((button) => button.dataset.serviceId));
    return state.services.filter((service) => service.active && selectedIds.has(String(service.id || service.name)));
  }

  function updateManualServiceSummary() {
    const selected = selectedManualServices();
    const count = selected.length;
    const label = count === 1 ? "1 usługa" : count < 5 ? `${count} usługi` : `${count} usług`;
    const hasUnknownPrice = selected.some((service) => service.price === null);
    const total = selected.reduce((sum, service) => sum + Number(service.price || 0), 0);
    $("#event-service-summary").textContent = count
      ? `${label} · ${hasUnknownPrice ? "—" : `${total} zł`}`
      : "Wybierz co najmniej jedną usługę";
  }

  function fillServiceChoices(host) {
    host.replaceChildren();
    const active = state.services.filter((service) => service.active);
    if (!active.length) {
      const empty = document.createElement("p");
      empty.className = "service-choice-empty";
      empty.textContent = "Brak aktywnych usług.";
      host.append(empty);
      updateManualServiceSummary();
      return;
    }
    active.forEach((service) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "service-choice";
      button.dataset.serviceId = String(service.id || service.name);
      button.setAttribute("aria-pressed", "false");
      const details = document.createElement("span");
      details.className = "service-choice-details";
      const name = document.createElement("strong");
      name.textContent = service.name;
      const meta = document.createElement("small");
      meta.textContent = `${service.duration} min · ${service.price} zł`;
      details.append(name, meta);
      const check = document.createElement("span");
      check.className = "service-choice-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = "✓";
      button.append(details, check);
      button.addEventListener("click", () => {
        const selected = button.classList.toggle("is-selected");
        button.setAttribute("aria-pressed", String(selected));
        updateManualServiceSummary();
      });
      host.append(button);
    });
    updateManualServiceSummary();
  }

  function mountWheel(id, value) {
    const wrap = $(`[data-wheel="${id}"]`), hidden = $(`#${id}`);
    if (!wrap || !hidden) return;
    wrap.replaceChildren();
    const [initialHour, initialMinute] = (value || "10:00").split(":").map(Number);
    const hourCol = document.createElement("div"); hourCol.className = "wheel-scroll"; hourCol.setAttribute("role", "listbox"); hourCol.setAttribute("aria-label", "Godzina");
    const colon = document.createElement("span"); colon.className = "wheel-colon"; colon.textContent = ":";
    const minuteCol = document.createElement("div"); minuteCol.className = "wheel-scroll minute-scroll"; minuteCol.setAttribute("role", "listbox"); minuteCol.setAttribute("aria-label", "Minuty");
    const wheel = { id, hidden, hourCol, minuteCol, hour: initialHour, minute: initialMinute < 30 ? 0 : 30, timer: 0 };
    function options(column, values, selected, part) {
      values.forEach((number) => {
        const button = document.createElement("button"); button.type = "button"; button.className = "wheel-option"; button.textContent = String(number).padStart(2, "0"); button.dataset.value = String(number); button.setAttribute("role", "option"); button.setAttribute("aria-selected", String(number === selected));
        button.addEventListener("click", () => { column.scrollTo({ top: values.indexOf(number) * 44, behavior: "smooth" }); wheel[part] = number; updateWheel(wheel); });
        column.append(button);
      });
    }
    options(hourCol, Array.from({ length: 24 }, (_, i) => i), wheel.hour, "hour");
    options(minuteCol, [0, 30], wheel.minute, "minute");
    const onScroll = (column, values, part) => {
      clearTimeout(wheel.timer); wheel.timer = setTimeout(() => { wheel[part] = values[Math.max(0, Math.min(values.length - 1, Math.round(column.scrollTop / 44)))]; updateWheel(wheel); }, 80);
    };
    hourCol.addEventListener("scroll", () => onScroll(hourCol, Array.from({ length: 24 }, (_, i) => i), "hour"), { passive: true });
    minuteCol.addEventListener("scroll", () => onScroll(minuteCol, [0, 30], "minute"), { passive: true });
    wrap.append(hourCol, colon, minuteCol);
    wheels.set(id, wheel);
    requestAnimationFrame(() => { hourCol.scrollTop = wheel.hour * 44; minuteCol.scrollTop = (wheel.minute === 30 ? 1 : 0) * 44; updateWheel(wheel); });
  }

  function updateWheel(wheel) {
    const value = `${String(wheel.hour).padStart(2, "0")}:${String(wheel.minute).padStart(2, "0")}`;
    wheel.hidden.value = value;
    [wheel.hourCol, wheel.minuteCol].forEach((column) => {
      const selected = column === wheel.hourCol ? String(wheel.hour) : String(wheel.minute);
      $$(".wheel-option", column).forEach((button) => {
        const active = button.dataset.value === selected;
        button.classList.toggle("selected", active); button.classList.toggle("near", Math.abs(Number(button.dataset.value) - Number(selected)) <= 1 && !active); button.setAttribute("aria-selected", String(active));
      });
    });
  }

  function checkConflict(date, start, end, omitId = null, type = "visit") {
    const begin = minutesOf(start), finish = minutesOf(end);
    if (finish <= begin) return "Godzina zakończenia musi być późniejsza niż rozpoczęcia."; if (begin < 13 * 60 && finish > 12 * 60) return "W czasie 12:00–13:00 salon ma stałą przerwę.";
    if (state.daysOff.some((item) => item.date <= date && (item.dateEnd || item.date) >= date)) return "Salon jest zamknięty w wybranym dniu.";
    if (type === "visit") {
      const dateObject = fromKey(date), day = state.hours[(dateObject.getDay() + 6) % 7];
      if (isClosed(dateObject) || !day?.open) return "Salon jest zamknięty w wybranym dniu.";
      if (begin < minutesOf(day.start) || finish > minutesOf(day.end)) return `Wizyta musi zmieścić się w godzinach pracy: ${day.start}–${day.end}.`;
    }
    const overlap = state.events.some((event) => event.id !== omitId && event.date === date && event.status !== "cancelled" && begin < minutesOf(event.end) && minutesOf(event.start) < finish);
    return overlap ? "Ten termin nachodzi na inne wydarzenie w kalendarzu." : "";
  }

  function addActivity(event, type) { state.activity.unshift({ id: makeId(), eventId: event.id, type, createdAt: Date.now() }); }

  function openAddEvent(date = selectedDate) {
    $("#event-form").reset();
    $("#event-date").value = dateKey(date);
    $("#event-error").textContent = "";
    $("#event-type").value = "visit";
    $("#event-service-picker").open = false;
    fillServiceChoices($("#event-services"));
    $("#visit-fields").hidden = false; $("#other-fields").hidden = true;
    $("#event-name").required = true; $("#event-phone").required = true; $("#event-title").required = false;
    mountWheel("event-start", "10:00"); mountWheel("event-end", "10:30");
    $("#event-modal").showModal();
  }

  async function submitEvent(formEvent) {
    formEvent.preventDefault();
    const submitButton = $("#event-form button[type='submit']");
    if (submitButton.disabled) return;
    const type = $("#event-type").value;
    const name = type === "visit" ? $("#event-name").value.trim() : $("#event-title").value.trim();
    const serviceIds = type === "visit" ? selectedManualServices().map((service) => String(service.id || service.name)) : [];
    const date = $("#event-date").value, start = $("#event-start").value, end = $("#event-end").value;
    const errorHost = $("#event-error");
    errorHost.textContent = "";
    if (!name) { errorHost.textContent = type === "visit" ? "Wpisz imię i nazwisko klienta." : "Wpisz tytuł wydarzenia."; return; }
    if (type === "visit" && !serviceIds.length) { errorHost.textContent = "Wybierz co najmniej jedną usługę."; return; }

    submitButton.disabled = true;
    submitButton.textContent = "Zapisuję…";
    try {
      // Refresh appointments, events and active services before validating the chosen slot.
      await loadRemoteState();
      const error = checkConflict(date, start, end, null, type);
      if (error) throw new Error(error);
      if (type === "visit") {
        const activeIds = new Set(state.services.filter((service) => service.active).map((service) => String(service.id || service.name)));
        if (serviceIds.some((id) => !activeIds.has(id))) {
          throw new Error("Lista usług uległa zmianie. Zamknij formularz i otwórz go ponownie.");
        }
        const { error: insertError } = await supabase.rpc("admin_create_barber_booking", {
          p_guest_name: name,
          p_guest_phone: $("#event-phone").value.trim(),
          p_booking_date: date,
          p_booking_time: start,
          p_duration_minutes: minutesOf(end) - minutesOf(start),
          p_service_ids: serviceIds
        });
        if (insertError) throw insertError;
      } else {
        const { error: insertError } = await supabase.from("barber_admin_events").insert({
          kind: "other", title: name, event_date: date, end_date: date,
          start_time: start, end_time: end, all_day: false
        });
        if (insertError) throw insertError;
      }
      $("#event-modal").close();
      selectDate(fromKey(date));
      showToast(type === "visit" ? "Dodano wizytę do wspólnego kalendarza." : "Dodano wydarzenie do wspólnego kalendarza.");
      loadRemoteState().catch(() => showToast("Wpis dodano, ale kalendarz nie odświeżył się. Odśwież panel."));
    } catch (error) {
      errorHost.textContent = error.message || "Nie udało się dodać wpisu. Spróbuj ponownie.";
    } finally {
      submitButton.disabled = false;
      submitButton.textContent = "Dodaj do kalendarza";
    }
  }

  async function submitReschedule(formEvent) {
    formEvent.preventDefault();
    const event = state.events.find((entry) => entry.id === selectedEventId); if (!event) return;
    const date = $("#reschedule-date").value, start = $("#reschedule-start").value, end = $("#reschedule-end").value;
    const error = checkConflict(date, start, end, event.id, event.type);
    if (error) { $("#reschedule-error").textContent = error; return; }
    const { error: updateError } = await supabase.rpc("admin_reschedule_barber_booking", {
      p_booking_id: event.remoteId || event.id, p_booking_date: date, p_booking_time: start
    });
    if (updateError) { $("#reschedule-error").textContent = updateError.message; return; }
    $("#detail-modal").close(); selectDate(fromKey(date));
    await loadRemoteState();
    showToast("Zmieniono termin rezerwacji.");
  }

  function renderAll() { renderActivity(); renderCalendar(); if ($("#page-events").classList.contains("active")) renderClosures(); }

  $$(".nav-link").forEach((button) => button.addEventListener("click", () => setPage(button.dataset.page)));
  $("#customers-refresh").addEventListener("click", loadCustomers);
  $("#month-back").addEventListener("click", () => { hasSelectedCalendarDate = false; renderCalendar(); });
  $("#change-toggle").addEventListener("click", () => {
    const opening = $("#change-actions").hidden;
    $("#change-actions").hidden = !opening;
    $("#change-toggle").setAttribute("aria-expanded", String(opening));
    $("#change-toggle span").textContent = opening ? "⌃" : "⌄";
  });
  $("#month-prev").addEventListener("click", () => { if (monthIndex(visibleMonth) > monthIndex(monthStart)) { visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1); selectedDate = preferredDateForMonth(visibleMonth); renderCalendar(); } });
  $("#month-next").addEventListener("click", () => { if (monthIndex(visibleMonth) < monthIndex(monthLimit) - 1) { visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1); selectedDate = preferredDateForMonth(visibleMonth); renderCalendar(); } });
  $("#week-prev").addEventListener("click", () => { const next = addDays(selectedDate, -7); if (next < monthStart) return; selectedDate = next; visibleMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1); renderCalendar(); });
  $("#week-next").addEventListener("click", () => { const next = addDays(selectedDate, 7); if (next >= monthLimit) return; selectedDate = next; visibleMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1); renderCalendar(); });
  $("#add-visit-calendar").addEventListener("click", () => openAddEvent(selectedDate));
  $("#add-visit-events").addEventListener("click", () => openAddEvent(today));
  $("#event-type").addEventListener("change", () => {
    const visit = $("#event-type").value === "visit";
    $("#visit-fields").hidden = !visit; $("#other-fields").hidden = visit;
    $("#event-name").required = visit; $("#event-phone").required = visit; $("#event-title").required = !visit;
    $("#event-error").textContent = "";
  });
  $("#event-form").addEventListener("submit", submitEvent);
  $("#reschedule-form").addEventListener("submit", submitReschedule);
  $("#cancel-confirm-back").addEventListener("click", () => { pendingCancelEventId = null; $("#cancel-confirm-modal").close(); });
  $("#cancel-confirm-modal").addEventListener("cancel", () => { pendingCancelEventId = null; });
  $("#cancel-confirm-accept").addEventListener("click", confirmCancelEvent);
  $("#add-day-off").addEventListener("click", () => {
    $("#dayoff-form").reset(); $("#dayoff-date").value = dateKey(selectedDate); $("#dayoff-date-end").value = dateKey(selectedDate); $("#dayoff-error").textContent = "";
    $("#dayoff-all-day").checked = true; $("#dayoff-time-fields").hidden = true;
    mountWheel("dayoff-start", "10:00"); mountWheel("dayoff-end", "19:00");
    $("#dayoff-modal").showModal();
  });
  $("#dayoff-all-day").addEventListener("change", () => { $("#dayoff-time-fields").hidden = $("#dayoff-all-day").checked; });
  $("#dayoff-form").addEventListener("submit", async (event) => {
    event.preventDefault(); const date = $("#dayoff-date").value, dateEnd = $("#dayoff-date-end").value, note = $("#dayoff-note").value.trim() || "Zamknięcie salonu";
    if (!date || !dateEnd || dateEnd < date) { $("#dayoff-error").textContent = "Data końcowa nie może być wcześniejsza niż początkowa."; return; }
    const dates = [];
    for (let current = fromKey(date); dateKey(current) <= dateEnd; current = addDays(current, 1)) dates.push(dateKey(current));
    let payload;
    if ($("#dayoff-all-day").checked) {
      const conflictDate = dates.find((day) => state.daysOff.some((item) => item.date <= day && (item.dateEnd || item.date) >= day) || state.events.some((item) => item.date === day && item.status !== "cancelled"));
      if (conflictDate) { $("#dayoff-error").textContent = `W dniu ${formatDate(fromKey(conflictDate), { day: "numeric", month: "long" })} istnieje już zamknięcie, wizyta lub wydarzenie.`; return; }
      payload = { kind: "closure", title: note, event_date: date, end_date: dateEnd, all_day: true, start_time: null, end_time: null };
    } else {
      const start = $("#dayoff-start").value, end = $("#dayoff-end").value;
      if (minutesOf(end) <= minutesOf(start)) { $("#dayoff-error").textContent = "Godzina końcowa musi być późniejsza niż początkowa."; return; }
      const conflict = dates.map((day) => checkConflict(day, start, end, null, "other")).find(Boolean);
      if (conflict) { $("#dayoff-error").textContent = conflict; return; }
      payload = { kind: "closure", title: note, event_date: date, end_date: dateEnd, all_day: false, start_time: start, end_time: end };
    }
    const { error: insertError } = await supabase.from("barber_admin_events").insert(payload);
    if (insertError) { $("#dayoff-error").textContent = insertError.message; return; }
    $("#dayoff-modal").close();
    await loadRemoteState();
    showToast("Dodano zamknięcie salonu do wspólnego kalendarza.");
  });
  function enablePullToRefresh() {
    let startY = null;
    let armed = false;
    const scrollTop = () => Math.max(window.scrollY, document.documentElement.scrollTop, document.body.scrollTop);
    window.addEventListener("touchstart", (event) => {
      startY = event.touches.length === 1 && scrollTop() <= 0 ? event.touches[0].clientY : null;
      armed = false;
    }, { passive: true });
    window.addEventListener("touchmove", (event) => {
      if (startY === null || event.touches.length !== 1) return;
      armed = event.touches[0].clientY - startY >= 96;
    }, { passive: true });
    window.addEventListener("touchend", () => {
      if (armed && scrollTop() <= 0) window.location.reload();
      startY = null;
      armed = false;
    }, { passive: true });
    window.addEventListener("touchcancel", () => { startY = null; armed = false; }, { passive: true });
  }

  enablePullToRefresh();
  initAdminAuth();
})();
