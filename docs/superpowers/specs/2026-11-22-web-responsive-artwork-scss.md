# 第 7 批响应式插画 SCSS 迁移设计

沿用[共享样式接入设计](2026-11-21-web-scss-integration.md)，将 [responsive-artwork.css](../../../apps/web/styles/responsive-artwork.css) 的手写来源迁入 [responsive-artwork.scss](../../../apps/web-scss/responsive-artwork.scss)。保留各历史段落的注释、选择器、媒体查询、声明顺序和优先级。两段 `:root` 继续在各自的层叠位置提供主题变量。

题库、记录、设置三种工具页的插画在同一处尺寸调整中共用 144 × 108 像素上限。将这对声明提为文件内 mixin，在原先三个选择器内展开。用锁定的 Dart Sass 编译手写 CSS 与 SCSS，比较完整正文。生成 CSS 继续供静态 Web、Pages 和离线 Windows 使用，由现有清单和一致性门禁校验。

双端探针通过导航切换实际页面，核对插画解码、容器裁切、透明效果、题库卡的选择与菜单、导入表单的键盘焦点及根元素变量。Web 覆盖 380／381、480／481、720／721、900／901、1179／1180／1181 像素和宽屏。桌面覆盖原生窗口最小宽度 900 像素及以上的断点与宽屏。各端在隔离 profile 中比较原层叠位置的基线，Windows 另外核对真实客户区、DPI、视口与画面边缘。[本批实施计划](../plans/2026-11-22-web-responsive-artwork-scss.md)
