(function () {
  try {
    if (location.pathname.indexOf("/admin") !== 0) {
      document.documentElement.classList.add("sf");
    } else if (localStorage.getItem("brownstore-admin-theme") === "dark") {
      document.documentElement.classList.add("admin-dark");
    }
  } catch (e) {}
})();
