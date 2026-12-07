import { memo, useEffect, useRef, useState } from "react";
import { File } from "lucide-react";
import { call } from "./api";

type Picture = { mime: string; data: string };
const srcFor = (image: Picture) => `data:${image.mime};base64,${image.data}`;
const closeRequest = (requestId: string) => void call("close_preview", { requestId }).catch(() => {});

type ThumbnailTask = { stopped: boolean; start: () => Promise<void> };
const thumbnailQueue: ThumbnailTask[] = [];
let activeThumbnails = 0;
function pumpThumbnails() {
  while (activeThumbnails < 2 && thumbnailQueue.length) {
    const task = thumbnailQueue.shift()!;
    if (task.stopped) continue;
    activeThumbnails++;
    void task.start().finally(() => {
      activeThumbnails--;
      pumpThumbnails();
    });
  }
}
const observe = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export const Thumbnail = memo(function Thumbnail({ remote, id, modified, paused }: {
  remote: string; id: string; modified: string; paused: boolean;
}) {
  const node = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; picture: Picture }>();
  const key = JSON.stringify([remote, id, modified]);
  const picture = loaded?.key === key ? loaded.picture : undefined;
  useEffect(() => {
    const element = node.current;
    if (!element) return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        observe.get(entry.target)?.(entry.isIntersecting);
      }
    });
    observe.set(element, visible => {
      setVisible(visible);
      if (!visible) setLoaded(undefined);
    });
    observer.observe(element);
    return () => {
      observer?.unobserve(element);
      observe.delete(element);
    };
  }, []);
  useEffect(() => {
    if (!visible || picture) return;
    const task: ThumbnailTask & { requestId?: string } = {
      stopped: false,
      async start() {
        const requestId = crypto.randomUUID();
        task.requestId = requestId;
        try {
          const value = await call<Picture | null>("drive_thumbnail", {
            item: { remote, id }, modified, requestId, cacheOnly: paused,
          });
          if (!task.stopped && value) setLoaded({ key, picture: value });
        } catch {
          // The file icon remains available when Drive has no thumbnail.
        } finally {
          if (task.stopped && !paused) closeRequest(requestId);
          task.requestId = undefined;
        }
      },
    };
    thumbnailQueue.push(task);
    pumpThumbnails();
    return () => {
      task.stopped = true;
      const index = thumbnailQueue.indexOf(task);
      if (index >= 0) thumbnailQueue.splice(index, 1);
      if (task.requestId && !paused) closeRequest(task.requestId);
    };
  }, [remote, id, modified, key, picture, visible, paused]);
  return <span className="file-thumbnail" ref={node} aria-hidden="true">
    {picture ? <img alt="" decoding="async" draggable={false} src={srcFor(picture)} /> : <File size={19} />}
  </span>;
});
