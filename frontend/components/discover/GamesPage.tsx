"use client";

import {
  ArrowLeft,
  Bomb,
  ChevronRight,
  Flag,
  Gamepad2,
  Grid3X3,
  LogOut,
  MousePointer2,
  RotateCcw,
  Settings,
  Sparkles,
  Timer,
  Trophy,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";

type GamesPageProps = {
  onBack: () => void;
};

type GameId = "2048" | "minesweeper";
type Direction = "left" | "right" | "up" | "down";

const BOARD_SIZE = 4;

function addRandomTile(board: number[]) {
  const empty = board.flatMap((value, index) => value === 0 ? [index] : []);
  if (!empty.length) return board;
  const next = [...board];
  const index = empty[Math.floor(Math.random() * empty.length)];
  next[index] = Math.random() < 0.9 ? 2 : 4;
  return next;
}

function create2048Board() {
  return addRandomTile(addRandomTile(Array(BOARD_SIZE * BOARD_SIZE).fill(0)));
}

function lineIndices(line: number, direction: Direction) {
  return Array.from({ length: BOARD_SIZE }, (_, position) => {
    if (direction === "left") return line * BOARD_SIZE + position;
    if (direction === "right") return line * BOARD_SIZE + BOARD_SIZE - 1 - position;
    if (direction === "up") return position * BOARD_SIZE + line;
    return (BOARD_SIZE - 1 - position) * BOARD_SIZE + line;
  });
}

function move2048Board(board: number[], direction: Direction) {
  const next = [...board];
  let gained = 0;
  for (let line = 0; line < BOARD_SIZE; line += 1) {
    const indices = lineIndices(line, direction);
    const values = indices.map((index) => board[index]).filter(Boolean);
    const merged: number[] = [];
    for (let index = 0; index < values.length; index += 1) {
      if (values[index] === values[index + 1]) {
        const value = values[index] * 2;
        merged.push(value);
        gained += value;
        index += 1;
      } else {
        merged.push(values[index]);
      }
    }
    while (merged.length < BOARD_SIZE) merged.push(0);
    indices.forEach((index, position) => { next[index] = merged[position]; });
  }
  const moved = next.some((value, index) => value !== board[index]);
  return { board: moved ? addRandomTile(next) : board, gained, moved };
}

function canMove2048(board: number[]) {
  if (board.some((value) => value === 0)) return true;
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let column = 0; column < BOARD_SIZE; column += 1) {
      const index = row * BOARD_SIZE + column;
      if (column + 1 < BOARD_SIZE && board[index] === board[index + 1]) return true;
      if (row + 1 < BOARD_SIZE && board[index] === board[index + BOARD_SIZE]) return true;
    }
  }
  return false;
}

function GameSettings({
  open,
  onToggle,
  onRestart,
  onExit,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  onRestart: () => void;
  onExit: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="game-settings-wrap">
      <button
        className="game-header-button"
        type="button"
        aria-label="游戏设置"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Settings />
        <span>设置</span>
      </button>
      {open && (
        <div className="game-settings-menu" role="menu" aria-label="游戏设置菜单">
          {children}
          <button type="button" role="menuitem" onClick={onRestart}>
            <RotateCcw /><span><b>重新开始</b><small>清空当前进度</small></span>
          </button>
          <button className="danger" type="button" role="menuitem" onClick={onExit}>
            <LogOut /><span><b>退出游戏</b><small>返回游戏选择页面</small></span>
          </button>
        </div>
      )}
    </div>
  );
}

function GamePageHeader({
  eyebrow,
  title,
  description,
  onLobby,
  settings,
}: {
  eyebrow: string;
  title: string;
  description: string;
  onLobby: () => void;
  settings: ReactNode;
}) {
  return (
    <header className="moments-header game-page-header">
      <button className="game-lobby-button" type="button" aria-label="返回游戏大厅" onClick={onLobby}>
        <ArrowLeft /><span>游戏大厅</span>
      </button>
      <div>
        <span className="tiny-label">{eyebrow}</span>
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      {settings}
    </header>
  );
}

function Game2048({ onExit }: { onExit: () => void }) {
  const [board, setBoard] = useState(create2048Board);
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(0);
  const [won, setWon] = useState(false);
  const [keepPlaying, setKeepPlaying] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const gameOver = !canMove2048(board);

  useEffect(() => {
    try { setBest(Number(window.localStorage.getItem("xichat:2048-best") || 0)); }
    catch { /* private browsing can disable storage */ }
  }, []);

  const move = useCallback((direction: Direction) => {
    if (gameOver || won && !keepPlaying) return;
    setBoard((current) => {
      const result = move2048Board(current, direction);
      if (!result.moved) return current;
      setScore((currentScore) => {
        const nextScore = currentScore + result.gained;
        setBest((currentBest) => {
          const nextBest = Math.max(currentBest, nextScore);
          try { window.localStorage.setItem("xichat:2048-best", String(nextBest)); }
          catch { /* best score still stays in memory */ }
          return nextBest;
        });
        return nextScore;
      });
      if (result.board.some((value) => value >= 2048)) setWon(true);
      return result.board;
    });
  }, [gameOver, keepPlaying, won]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const directions: Record<string, Direction | undefined> = {
        ArrowLeft: "left", a: "left", A: "left",
        ArrowRight: "right", d: "right", D: "right",
        ArrowUp: "up", w: "up", W: "up",
        ArrowDown: "down", s: "down", S: "down",
      };
      const direction = directions[event.key];
      if (!direction) return;
      event.preventDefault();
      move(direction);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [move]);

  function restart() {
    setBoard(create2048Board());
    setScore(0);
    setWon(false);
    setKeepPlaying(false);
    setSettingsOpen(false);
  }

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    pointerStart.current = { x: event.clientX, y: event.clientY };
  }

  function pointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointerStart.current) return;
    const deltaX = event.clientX - pointerStart.current.x;
    const deltaY = event.clientY - pointerStart.current.y;
    pointerStart.current = null;
    if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < 24) return;
    if (Math.abs(deltaX) > Math.abs(deltaY)) move(deltaX > 0 ? "right" : "left");
    else move(deltaY > 0 ? "down" : "up");
  }

  return (
    <section className="moments-page game-center-page">
      <GamePageHeader
        eyebrow="NUMBER PUZZLE"
        title="2048"
        description="使用方向键、WASD 或滑动合并数字"
        onLobby={onExit}
        settings={(
          <GameSettings
            open={settingsOpen}
            onToggle={() => setSettingsOpen((open) => !open)}
            onRestart={restart}
            onExit={onExit}
          />
        )}
      />
      <div className="game-scroller">
        <div className="game-2048-shell">
          <div className="game-score-row">
            <span><small>当前分数</small><strong>{score}</strong></span>
            <span><small>最佳成绩</small><strong>{best}</strong></span>
          </div>
          <div
            className="game-2048-board"
            role="group"
            aria-label="2048 游戏棋盘"
            tabIndex={0}
            onPointerDown={pointerDown}
            onPointerUp={pointerUp}
            onPointerCancel={() => { pointerStart.current = null; }}
          >
            {board.map((value, index) => (
              <span
                className={`game-2048-tile value-${Math.min(value, 2048)}`}
                aria-label={value ? `${value}` : "空格"}
                key={index}
              >
                {value || ""}
              </span>
            ))}
            {(gameOver || won && !keepPlaying) && (
              <div className="game-result-overlay">
                {won ? <Trophy /> : <Gamepad2 />}
                <strong>{won ? "你合成了 2048！" : "本局结束"}</strong>
                <small>{won ? "可以继续挑战更大的数字" : `最终得分 ${score}`}</small>
                <div>
                  {won && <button type="button" onClick={() => setKeepPlaying(true)}>继续游戏</button>}
                  <button type="button" onClick={restart}>再来一局</button>
                </div>
              </div>
            )}
          </div>
          <div className="game-help">
            <Sparkles />
            <span><b>玩法</b><small>相同数字碰撞时会合并；尝试合成 2048。</small></span>
          </div>
          <div className="game-direction-pad" aria-label="2048 方向控制">
            <button type="button" aria-label="向上移动" onClick={() => move("up")}>↑</button>
            <button type="button" aria-label="向左移动" onClick={() => move("left")}>←</button>
            <button type="button" aria-label="向下移动" onClick={() => move("down")}>↓</button>
            <button type="button" aria-label="向右移动" onClick={() => move("right")}>→</button>
          </div>
        </div>
      </div>
    </section>
  );
}

type MineCell = {
  mine: boolean;
  revealed: boolean;
  flagged: boolean;
  adjacent: number;
};

type MineDifficulty = {
  id: "easy" | "medium" | "hard";
  label: string;
  rows: number;
  columns: number;
  mines: number;
};

const MINE_DIFFICULTIES: MineDifficulty[] = [
  { id: "easy", label: "初级 · 9×9", rows: 9, columns: 9, mines: 10 },
  { id: "medium", label: "中级 · 12×12", rows: 12, columns: 12, mines: 22 },
  { id: "hard", label: "高级 · 16×16", rows: 16, columns: 16, mines: 40 },
];

function emptyMineBoard(difficulty: MineDifficulty): MineCell[] {
  return Array.from({ length: difficulty.rows * difficulty.columns }, () => ({
    mine: false,
    revealed: false,
    flagged: false,
    adjacent: 0,
  }));
}

function mineNeighbours(index: number, difficulty: MineDifficulty) {
  const row = Math.floor(index / difficulty.columns);
  const column = index % difficulty.columns;
  const neighbours: number[] = [];
  for (let rowOffset = -1; rowOffset <= 1; rowOffset += 1) {
    for (let columnOffset = -1; columnOffset <= 1; columnOffset += 1) {
      if (!rowOffset && !columnOffset) continue;
      const nextRow = row + rowOffset;
      const nextColumn = column + columnOffset;
      if (nextRow >= 0 && nextRow < difficulty.rows &&
          nextColumn >= 0 && nextColumn < difficulty.columns) {
        neighbours.push(nextRow * difficulty.columns + nextColumn);
      }
    }
  }
  return neighbours;
}

function createMineBoard(difficulty: MineDifficulty, safeIndex: number) {
  const board = emptyMineBoard(difficulty);
  const excluded = new Set([safeIndex, ...mineNeighbours(safeIndex, difficulty)]);
  const candidates = board.flatMap((_, index) => excluded.has(index) ? [] : [index]);
  for (let index = candidates.length - 1; index > 0; index -= 1) {
    const random = Math.floor(Math.random() * (index + 1));
    [candidates[index], candidates[random]] = [candidates[random], candidates[index]];
  }
  candidates.slice(0, difficulty.mines).forEach((index) => { board[index].mine = true; });
  board.forEach((cell, index) => {
    cell.adjacent = mineNeighbours(index, difficulty)
      .filter((neighbour) => board[neighbour].mine).length;
  });
  return board;
}

function revealMineCells(board: MineCell[], start: number, difficulty: MineDifficulty) {
  const next = board.map((cell) => ({ ...cell }));
  const queue = [start];
  const visited = new Set<number>();
  while (queue.length) {
    const index = queue.shift()!;
    if (visited.has(index) || next[index].flagged) continue;
    visited.add(index);
    next[index].revealed = true;
    if (!next[index].mine && next[index].adjacent === 0) {
      mineNeighbours(index, difficulty).forEach((neighbour) => {
        if (!visited.has(neighbour) && !next[neighbour].mine) queue.push(neighbour);
      });
    }
  }
  return next;
}

function Minesweeper({ onExit }: { onExit: () => void }) {
  const [difficulty, setDifficulty] = useState(MINE_DIFFICULTIES[0]);
  const [board, setBoard] = useState(() => emptyMineBoard(MINE_DIFFICULTIES[0]));
  const [status, setStatus] = useState<"ready" | "playing" | "won" | "lost">("ready");
  const [seconds, setSeconds] = useState(0);
  const [flagMode, setFlagMode] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const flagged = board.filter((cell) => cell.flagged).length;

  useEffect(() => {
    if (status !== "playing") return;
    const timer = window.setInterval(() => setSeconds((current) => Math.min(999, current + 1)), 1000);
    return () => window.clearInterval(timer);
  }, [status]);

  function restart(nextDifficulty = difficulty) {
    setDifficulty(nextDifficulty);
    setBoard(emptyMineBoard(nextDifficulty));
    setStatus("ready");
    setSeconds(0);
    setFlagMode(false);
    setSettingsOpen(false);
  }

  function reveal(index: number) {
    if (status === "won" || status === "lost" || board[index].flagged || board[index].revealed) return;
    let working = board;
    if (status === "ready") {
      working = createMineBoard(difficulty, index);
      setStatus("playing");
    }
    if (working[index].mine) {
      setBoard(working.map((cell) => cell.mine ? { ...cell, revealed: true } : cell));
      setStatus("lost");
      return;
    }
    const next = revealMineCells(working, index, difficulty);
    if (next.every((cell) => cell.mine || cell.revealed)) {
      setStatus("won");
      setBoard(next.map((cell) => cell.mine ? { ...cell, flagged: true } : cell));
    } else {
      setBoard(next);
    }
  }

  function toggleFlag(index: number) {
    if (status === "won" || status === "lost" || board[index].revealed) return;
    setBoard((current) => current.map((cell, cellIndex) => {
      if (cellIndex !== index) return cell;
      if (!cell.flagged && flagged >= difficulty.mines) return cell;
      return { ...cell, flagged: !cell.flagged };
    }));
  }

  function cellLabel(cell: MineCell, index: number) {
    const row = Math.floor(index / difficulty.columns) + 1;
    const column = index % difficulty.columns + 1;
    if (cell.flagged) return `第 ${row} 行第 ${column} 列，已插旗`;
    if (!cell.revealed) return `第 ${row} 行第 ${column} 列，未揭开`;
    if (cell.mine) return `第 ${row} 行第 ${column} 列，地雷`;
    return `第 ${row} 行第 ${column} 列，${cell.adjacent ? `数字 ${cell.adjacent}` : "空白"}`;
  }

  return (
    <section className="moments-page game-center-page">
      <GamePageHeader
        eyebrow="CLASSIC PUZZLE"
        title="扫雷"
        description="排除安全方块，为所有地雷插上旗帜"
        onLobby={onExit}
        settings={(
          <GameSettings
            open={settingsOpen}
            onToggle={() => setSettingsOpen((open) => !open)}
            onRestart={() => restart()}
            onExit={onExit}
          >
            <div className="game-settings-group">
              <small>难度</small>
              {MINE_DIFFICULTIES.map((option) => (
                <button
                  className={difficulty.id === option.id ? "selected" : ""}
                  type="button"
                  key={option.id}
                  onClick={() => restart(option)}
                >
                  <Grid3X3 /><span><b>{option.label}</b><small>{option.mines} 枚地雷</small></span>
                </button>
              ))}
            </div>
          </GameSettings>
        )}
      />
      <div className="game-scroller">
        <div className="minesweeper-shell">
          <div className="mine-status-row">
            <span><Bomb /><small>剩余</small><strong>{Math.max(0, difficulty.mines - flagged)}</strong></span>
            <span><Timer /><small>用时</small><strong>{String(seconds).padStart(3, "0")}</strong></span>
            <button
              className={flagMode ? "active" : ""}
              type="button"
              aria-pressed={flagMode}
              onClick={() => setFlagMode((enabled) => !enabled)}
            >
              {flagMode ? <Flag /> : <MousePointer2 />}
              <span>{flagMode ? "插旗模式" : "挖掘模式"}</span>
            </button>
          </div>
          <div className="mine-board-wrap">
            <div
              className={`mine-board ${status}`}
              style={{
                gridTemplateColumns: `repeat(${difficulty.columns}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${difficulty.rows}, minmax(0, 1fr))`,
              }}
              role="grid"
              aria-label={`${difficulty.label}扫雷棋盘`}
            >
              {board.map((cell, index) => (
                <button
                  className={`mine-cell ${cell.revealed ? "revealed" : ""} ${cell.flagged ? "flagged" : ""} number-${cell.adjacent}`}
                  type="button"
                  role="gridcell"
                  aria-label={cellLabel(cell, index)}
                  onClick={() => flagMode ? toggleFlag(index) : reveal(index)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    toggleFlag(index);
                  }}
                  key={index}
                >
                  {cell.flagged ? <Flag /> : cell.revealed && cell.mine ? <Bomb /> : cell.revealed && cell.adjacent ? cell.adjacent : ""}
                </button>
              ))}
              {(status === "won" || status === "lost") && (
                <div className="mine-result-overlay">
                  {status === "won" ? <Trophy /> : <Bomb />}
                  <strong>{status === "won" ? "排雷成功！" : "踩到地雷了"}</strong>
                  <small>{status === "won" ? `用时 ${seconds} 秒` : "调整策略，再试一次"}</small>
                  <button type="button" onClick={() => restart()}>再来一局</button>
                </div>
              )}
            </div>
          </div>
          <div className="game-help">
            <Flag />
            <span><b>操作提示</b><small>电脑端可右键插旗；手机端请切换“插旗模式”。首次挖掘一定安全。</small></span>
          </div>
        </div>
      </div>
    </section>
  );
}

function GameLobby({ onChoose, onBack }: { onChoose: (game: GameId) => void; onBack: () => void }) {
  return (
    <section className="moments-page game-center-page">
      <header className="moments-header game-lobby-header">
        <button className="mobile-back discover-mobile-back" type="button" onClick={onBack} aria-label="返回发现列表"><ArrowLeft /></button>
        <div>
          <span className="tiny-label">MINI GAMES</span>
          <h2>小游戏</h2>
          <p>放松一下，选择一个游戏立即开始</p>
        </div>
      </header>
      <div className="game-scroller game-lobby-scroller">
        <div className="game-lobby-intro">
          <span><Gamepad2 /></span>
          <div><h3>今天想玩什么？</h3><p>游戏进度只保存在当前页面，不会发送给其他用户。</p></div>
        </div>
        <div className="game-card-grid">
          <button className="game-card game-card-2048" type="button" onClick={() => onChoose("2048")}>
            <span className="game-card-preview preview-2048" aria-hidden="true">
              <i>2</i><i>4</i><i>8</i><i>16</i>
            </span>
            <span className="game-card-copy">
              <small>NUMBER PUZZLE</small>
              <b>2048</b>
              <p>滑动合并相同数字，向 2048 发起挑战。</p>
              <i>开始游戏 <ChevronRight /></i>
            </span>
          </button>
          <button className="game-card game-card-mine" type="button" onClick={() => onChoose("minesweeper")}>
            <span className="game-card-preview preview-mine" aria-hidden="true">
              <i>1</i><i>2</i><i><Flag /></i><i><Bomb /></i>
            </span>
            <span className="game-card-copy">
              <small>CLASSIC PUZZLE</small>
              <b>扫雷</b>
              <p>观察数字线索，找出藏在方格下的所有地雷。</p>
              <i>开始游戏 <ChevronRight /></i>
            </span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function GamesPage({ onBack }: GamesPageProps) {
  const [game, setGame] = useState<GameId | null>(null);
  const content = useMemo(() => {
    if (game === "2048") return <Game2048 onExit={() => setGame(null)} />;
    if (game === "minesweeper") return <Minesweeper onExit={() => setGame(null)} />;
    return <GameLobby onChoose={setGame} onBack={onBack} />;
  }, [game, onBack]);
  return content;
}
