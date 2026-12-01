# 内嵌演示：哈希表为什么平均是 O(1)

普通 Markdown 段落照常渲染，上面的标题、下面的列表、`行内代码` 都由内置管线负责。

- 键经过哈希函数 → 桶下标
- 桶里可能有冲突 → 链地址法挂上去
- 冲突少时，桶链长度近似常数

下面这一块用标记换成了真跑的 iframe：点桶看命中路径。

<!-- embed h=380 -->
<div class="ht">
  <style>
    .ht { font: 13px/1.6 ui-monospace, monospace; color: #d6d6d6; }
    .ht h2 { font-size: 13px; margin: 0 0 10px; color: #eee; letter-spacing: 0; }
    .ht h2::after { content: '.'; color: #e8b34b; }
    .ht .buckets { display: flex; gap: 6px; flex-wrap: wrap; }
    .ht .bucket {
      min-width: 64px; padding: 8px 6px; cursor: pointer; text-align: center;
      border: 1px solid #3a3a3a; border-radius: 5px; background: #191919;
      transition: border-color .15s, background .15s;
    }
    .ht .bucket:hover { border-color: #555; }
    .ht .bucket.on { border-color: #e8b34b; background: #241f14; }
    .ht .idx { color: #777; font-size: 11px; }
    .ht .chain { margin-top: 2px; color: #999; }
    .ht .chain b { color: #e8b34b; font-weight: 400; }
    .ht p { margin: 10px 0 0; color: #8a8a8a; font-size: 12px; min-height: 20px; }
    .ht .pulse { animation: ht-pulse 1.2s ease-in-out infinite; }
    @keyframes ht-pulse { 0%, 100% { opacity: .3 } 50% { opacity: 1 } }
  </style>
  <h2>桶下标 = hash(key) % 8</h2>
  <div class="buckets" id="ht-buckets"></div>
  <p id="ht-note">点一个桶：命中的链会亮起来。</p>
  <script>
    (function () {
      var CHAINS = [[], ['a'], [], ['b', 'i'], [], ['c', 'd', 'j'], [], ['e']];
      var boxes = document.getElementById('ht-buckets');
      var note = document.getElementById('ht-note');
      CHAINS.forEach(function (chain, i) {
        var box = document.createElement('div');
        box.className = 'bucket';
        box.innerHTML = '<div class="idx">[' + i + ']</div><div class="chain">'
          + (chain.length ? chain.map(function (k) { return '<b>' + k + '</b>' }).join(' → ') : '—')
          + '</div>';
        box.onclick = function () {
          Array.prototype.forEach.call(document.querySelectorAll('.bucket'), function (el) {
            el.classList.remove('on');
          });
          box.classList.add('on');
          note.textContent = chain.length
            ? '桶 ' + i + '：比较 ' + chain.length + ' 次命中；链越长越接近 O(n)。'
            : '桶 ' + i + '：空桶，一次比较就知道没有。';
        };
        boxes.appendChild(box);
      });
    })();
  </script>
</div>

## 小结

平均 O(1) 的前提是"桶链短"，也就是哈希把键分散得够开——不是"哈希表很魔法"。
