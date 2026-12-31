/* The VIP seat prize on the Club and Reflection pages. 0 = hidden, 1 = showing. Leave it at 0 until Ella says so. */
window.TR_WIN=0;
document.addEventListener('DOMContentLoaded',function(){document.querySelectorAll('[data-win]').forEach(function(e){e.hidden=!window.TR_WIN})});
/* Time Rich Club: the members' menu on every page under /replay/.
   Put it in the <head> without defer. Pages under /replay/ other than /replay/
   itself send anyone without the access code back to the code box.
   CODE_HASH must match CODE_HASH in replay/index.html: change both together.
   This is a shared code on a static page. It keeps casual visitors out, nothing more. */
(function () {
  var CODE_HASH = '4a2b9b959825b6f4c9ae242072b24e6e82c82ec7c02949f52dd766686bae29ea', KEY = 'tr_replay_unlocked';
  var here = location.pathname.replace(/index\.html$/, '').replace(/\/?$/, '/');
  var home = here === '/replay/', open = false;
  try { open = localStorage.getItem(KEY) === CODE_HASH; } catch (e) {}
  if (!open && !home) { document.documentElement.hidden = true; location.replace('/replay/'); return; }
  var LINKS = [['Club', '/replay/club/'], ['Replays', '/replay/'], ['Prompts + Downloads', '/replay/prompts/'], ['2027 Reflection', '/replay/reflection/'], ['Offers', '/replay/#offers']];
  function menu() {
    if (document.querySelector('.tr-menu')) return;
    var css = document.createElement('style');
    css.textContent = '.tr-menu{background:#6b2119;color:#fbf9f3;font:600 15px/1.2 Inter,system-ui,sans-serif;position:relative;z-index:5}.tr-menu>div{display:flex;align-items:center;gap:8px 28px;max-width:1180px;margin:0 auto;padding:8px 24px}.tr-menu .lg{flex:none;display:flex;align-items:center;min-height:44px}.tr-menu .lg img{display:block;width:180px;height:auto}.tr-menu ul{display:flex;gap:2px;list-style:none;margin:0 0 0 auto;padding:0;overflow-x:auto;scrollbar-width:none;max-width:100%}.tr-menu li{flex:none}.tr-menu ul a{display:flex;align-items:center;min-height:44px;padding:0 14px;color:inherit;text-decoration:none;white-space:nowrap;border-bottom:2px solid transparent}.tr-menu ul a:hover{border-color:#fbf9f380}.tr-menu ul a[aria-current]{border-color:#fbf9f3}.tr-menu a:focus-visible{outline:2px solid #fbf9f3;outline-offset:-2px}.tr-menu~header>img{display:none}@media(max-width:940px){.tr-menu>div{flex-direction:column;align-items:stretch;gap:0;padding:8px 0 4px}.tr-menu .lg{padding:0 16px}.tr-menu ul{margin:0;padding:0 6px}}';
    document.head.appendChild(css);
    var nav = document.createElement('nav'), ul = document.createElement('ul');
    nav.className = 'tr-menu'; nav.setAttribute('aria-label', 'Members');
    LINKS.forEach(function (l) {
      var li = document.createElement('li'), a = document.createElement('a');
      a.href = l[1]; a.textContent = l[0];
      if (l[1] === here) a.setAttribute('aria-current', 'page');
      li.appendChild(a); ul.appendChild(li);
    });
    var box = document.createElement('div'), lg = document.createElement('a'), im = document.createElement('img');
    lg.className = 'lg'; lg.href = '/replay/'; im.src = '/replay/brand/logo-cream.png'; im.alt = 'Time Rich Club'; lg.appendChild(im);
    box.appendChild(lg); box.appendChild(ul); nav.appendChild(box); document.body.insertBefore(nav, document.body.firstChild);
  }
  window.TRMembersMenu = menu;
  if (open) { if (document.body) menu(); else document.addEventListener('DOMContentLoaded', menu); }
})();
