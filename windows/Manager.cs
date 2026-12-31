using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Text;

using System.Text.RegularExpressions;

class App : ApplicationContext {
 public sealed class Instance {
   public string id {get;set;}
   public string name {get;set;}
   public string root {get;set;}
   public string desktopRoot {get;set;}
   public string pwsh {get;set;}
   public string profile {get;set;}
   public string node {get;set;}
   public int port {get;set;}
   public string pinsSha256 {get;set;}
   public bool legacy {get;set;}
   public override string ToString(){return name;}
 }
 static readonly string Home=AppDomain.CurrentDomain.BaseDirectory;
 static Instance[] instances;
 static string Id,registryHash;
 Instance current;
 string Root {get{return current.root;}}
 string Control {get{return Path.Combine(Root,"control")+Path.DirectorySeparatorChar;}}
 static string LocalPath(string path){
   if(String.IsNullOrWhiteSpace(path)||!Regex.IsMatch(path,@"^[A-Za-z]:\\")||
      path.IndexOfAny(Path.GetInvalidPathChars())>=0||path.IndexOf(':',2)>=0||
      !String.Equals(Path.GetFullPath(path),path,StringComparison.OrdinalIgnoreCase)||
      path.EndsWith(@"\")||Regex.IsMatch(path,@"[. ](\\|$)"))throw new InvalidDataException();
   return path;
 }
 static void LoadInstances(){
   var file=Path.Combine(Home,"instances.json");
   var settings=File.ReadAllBytes(file);
   using(var sha=System.Security.Cryptography.SHA256.Create())registryHash=BitConverter.ToString(sha.ComputeHash(settings)).Replace("-","");
   instances=Json.Deserialize<Instance[]>(Encoding.UTF8.GetString(settings).TrimStart('\uFEFF'));
   if(instances==null||instances.Length==0)throw new InvalidDataException();
   var ids=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
   var roots=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
   var ports=new HashSet<int>();
   foreach(var item in instances){
     if(!Regex.IsMatch(item.id??"", @"\A[a-z0-9][a-z0-9-]{0,39}\z")||
        !Regex.IsMatch(item.profile??"", @"\A[a-z0-9][a-z0-9-]{0,62}\z")||
        String.IsNullOrWhiteSpace(item.name)||item.name.Length>60||item.port<1024||item.port>65535||
        !ids.Add(item.id)||!roots.Add(LocalPath(item.root))||!ports.Add(item.port))throw new InvalidDataException();
     LocalPath(item.desktopRoot);
     if(!String.Equals(Path.GetFileName(LocalPath(item.pwsh)),"pwsh.exe",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException();
     if(!String.IsNullOrEmpty(item.node))LocalPath(item.node);
     if(!item.legacy && !Regex.IsMatch(item.pinsSha256??"", @"\A[0-9a-fA-F]{64}\z"))throw new InvalidDataException();
     if(item.legacy && (item.port!=13080 || !String.Equals(item.root,@"D:\Projects\Super-agent-Instance",StringComparison.OrdinalIgnoreCase)))throw new InvalidDataException();
   }
   // Scope second-launch events to this installed manager, never to a selected row.
   using(var sha=System.Security.Cryptography.SHA256.Create())
     Id=@"Local\SuperAgent_"+BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(file.ToUpperInvariant())),0,12).Replace("-","")+"_";
 }
 static string[] Actions={"status","start","stop","pause","resume","panel","tray"};
 static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
 static long Now {get{return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();}}
 [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
 static Icon Mark(Color color,string kind) {
  using(var bmp=new Bitmap(48,48))using(var g=Graphics.FromImage(bmp)){
   g.SmoothingMode=SmoothingMode.AntiAlias;
   using(var b=new SolidBrush(color)){g.FillEllipse(b,1,1,46,46);}
   if(kind=="start")g.FillPolygon(Brushes.White,new[]{new Point(18,12),new Point(37,24),new Point(18,36)});
   else if(kind=="stop")g.FillRectangle(Brushes.White,15,15,18,18);
   else if(kind=="panel"){using(var p=new Pen(Color.White,3)){g.DrawRectangle(p,11,14,26,20);g.DrawLine(p,11,20,37,20);g.DrawLine(p,20,20,20,34);}}
   else using(var pen=new Pen(Color.White,5)){pen.StartCap=LineCap.Round;pen.EndCap=LineCap.Round;pen.LineJoin=LineJoin.Round;g.DrawLines(pen,new[]{new Point(31,13),new Point(17,13),new Point(14,20),new Point(33,27),new Point(30,35),new Point(16,35)});}
   var ptr=bmp.GetHicon();try{return (Icon)Icon.FromHandle(ptr).Clone();}finally{DestroyIcon(ptr);}
  }
 }
 // Keep status colors quiet. The controls inherit neutral window and text colors.
 static readonly Color Online=Color.FromArgb(65,103,92), Amber=Color.FromArgb(147,111,68),
   Red=Color.FromArgb(160,66,64), Slate=Color.FromArgb(99,106,117), Blue=Color.FromArgb(60,79,105);
 [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h,int key,ref int value,int size);
 bool dark,themeReady,preview;
 string preference="system";
 long nextThemeCheck;
 Color Paper,Ink,Muted,Line,Bg,Accent,OnAccent,Warning,Good;
 ComboBox selector;
 Label instanceName;
 ContextMenuStrip menu;
 ToolStripMenuItem appearance,language;
 static readonly string LanguageFile=Path.Combine(Home,"language.txt");
 static bool chinese;
 static string L(string en,string zh){return chinese?zh:en;}
 readonly Dictionary<string,string> labels=new Dictionary<string,string>{
     {"Account","执行账号"},
     {"Runtime","运行环境"},
     {"Host PID","宿主 PID"},
     {"Worker","执行 Agent"},
     {"Orchestrator","调度 Agent"},
     {"Subagent","协作 Agent"},
     {"Running","运行中"},
     {"Open tickets","未结束工单"},
     {"Pending threads","待处理会话"},
     {"Replies due","待发回执"},
     {"Completed","已完成"},
     {"Appearance","外观"},
     {"Language","语言"},
     {"Use system setting","跟随系统"},
     {"Light","浅色"},
     {"Dark","深色"},
     {"Show panel","查看运行状态"},
     {"Exit panel (keep service running)","退出托盘（不停止服务）"},
     {"Shut down safely","安全停机"},
     {"Open dashboard","打开管理页"},
     {"Check again","重新检查"},
     {"Start service","启动服务"},
     {"Pause intake","暂停接单"},
 };
 readonly List<Action> translate=new List<Action>();
 void BindLabel(string key,Action<string> set){
   string zh;
   if(labels.TryGetValue(key,out zh))translate.Add(()=>set(L(key,zh)));
 }
 void SetLanguage(bool zh){
   chinese=zh;
   win.SuspendLayout();
   foreach(var apply in translate)apply();
   selector.AccessibleName=L("Select instance","选择实例");
   foreach(ToolStripMenuItem opt in language.DropDownItems)opt.Checked=(bool)opt.Tag==zh;
   if(current!=null){orchestrator.Text=worker.Text=subagent.Text="";Refresh();}
   win.ResumeLayout();
 }
 void AddLanguage(string label,bool zh){
   var opt=new ToolStripMenuItem(label){Tag=zh};
   opt.Click+=(s,e)=>{
     SetLanguage(zh);
     try{File.WriteAllText(LanguageFile,zh?"zh":"en");}
     catch{Tip(L("Language changed for this session only.","语言已切换，本次设置未能保存。"));}
   };
   language.DropDownItems.Add(opt);
 }
 ToolStripSeparator commandsEnd;
 readonly List<Control> onlineFields=new List<Control>();
 readonly List<Label> subdued=new List<Label>(),dividers=new List<Label>(),cells=new List<Label>();
 static readonly string ThemeFile=Path.Combine(Home,"appearance.txt");
 static bool SystemDark(){
   try{return Convert.ToInt32(Microsoft.Win32.Registry.GetValue(
     @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize","AppsUseLightTheme",1))==0;}
   catch{return false;}
 }
 void TitleBar(){
   if(!win.IsHandleCreated)return;
   int value=dark?1:0;
   try{if(DwmSetWindowAttribute(win.Handle,20,ref value,4)!=0)DwmSetWindowAttribute(win.Handle,19,ref value,4);}
   catch(DllNotFoundException){}catch(EntryPointNotFoundException){}
 }
 sealed class MenuColors:ProfessionalColorTable {
   readonly App app;
   public MenuColors(App owner){app=owner;UseSystemColors=false;}
   public override Color ToolStripDropDownBackground {get{return app.Paper;}}
   public override Color MenuBorder {get{return app.Line;}}
   public override Color MenuItemSelected {get{return app.Bg;}}
   public override Color MenuItemBorder {get{return app.Line;}}
   public override Color MenuItemSelectedGradientBegin {get{return app.Bg;}}
   public override Color MenuItemSelectedGradientEnd {get{return app.Bg;}}
   public override Color ImageMarginGradientBegin {get{return app.Paper;}}
   public override Color ImageMarginGradientMiddle {get{return app.Paper;}}
   public override Color ImageMarginGradientEnd {get{return app.Paper;}}
   public override Color SeparatorDark {get{return app.Line;}}
   public override Color SeparatorLight {get{return app.Paper;}}
   public override Color CheckBackground {get{return app.Bg;}}
 }
 void PaintButton(Button b){
   bool primary=b==start||b==pause;
   b.BackColor=!b.Enabled?Bg:primary?Accent:Paper;
   b.ForeColor=!b.Enabled?Muted:primary?OnAccent:b==stop?Warning:Ink;
   b.FlatAppearance.BorderColor=!b.Enabled?Line:primary?Accent:Line;
   b.FlatAppearance.MouseOverBackColor=primary?ControlPaint.Light(Accent,.10f):Bg;
   b.FlatAppearance.MouseDownBackColor=primary?ControlPaint.Dark(Accent,.08f):Line;
 }
 void PaintBadge(){
   badge.ForeColor=uncertain?Warning:valid?Good:Muted;
 }
 void ApplyTheme(){
   bool useDark=preference=="dark"||(preference=="system"&&SystemDark());
   if(themeReady&&useDark==dark)return;
   dark=useDark;themeReady=true;
   Paper=dark?Color.FromArgb(32,33,36):Color.FromArgb(252,252,252);
   Ink=dark?Color.FromArgb(234,235,238):Color.FromArgb(37,39,44);
   Muted=dark?Color.FromArgb(178,182,190):Color.FromArgb(94,99,109);
   Line=dark?Color.FromArgb(68,71,77):Color.FromArgb(215,218,223);
   Bg=dark?Color.FromArgb(44,46,50):Color.FromArgb(242,243,245);
   Accent=dark?Color.FromArgb(167,187,213):Blue;
   OnAccent=dark?Color.FromArgb(26,37,51):Color.White;
   Warning=dark?Color.FromArgb(236,164,159):Red;
   Good=dark?Color.FromArgb(160,195,180):Online;
   win.BackColor=Paper;win.ForeColor=Ink;
   foreach(Control c in win.Controls)if(c is Label)c.ForeColor=Ink;
   foreach(var label in subdued)label.ForeColor=Muted;
   foreach(var rule in dividers)rule.BackColor=Line;
   foreach(var field in cells)field.BackColor=Bg;
   selector.BackColor=Bg;selector.ForeColor=Ink;
   foreach(var b in new[]{start,pause,panel,stop})PaintButton(b);
   menu.Renderer=language.DropDown.Renderer=appearance.DropDown.Renderer=new ToolStripProfessionalRenderer(new MenuColors(this));
   menu.ForeColor=language.DropDown.ForeColor=appearance.DropDown.ForeColor=Ink;
   menu.BackColor=language.DropDown.BackColor=appearance.DropDown.BackColor=Paper;
   PaintBadge();TitleBar();
   win.Invalidate(true);
 }
 void SetAppearance(string choice){
   preference=choice;
   foreach(ToolStripMenuItem opt in appearance.DropDownItems)opt.Checked=(string)opt.Tag==choice;
   ApplyTheme();
 }
 void AddAppearance(string label,string choice){
   var opt=new ToolStripMenuItem(label){Tag=choice};
   opt.Click+=(s,e)=>{
     SetAppearance(choice);
     try{File.WriteAllText(ThemeFile,choice);}
     catch{Tip(L("Theme applied. This preference could not be saved.","外观已切换，本次设置未能保存。"));}
   };
   appearance.DropDownItems.Add(opt);
 }

 [STAThread] static void Main(string[] args){
  var action=args.Length==0?"status":args[0];
  if(action=="icons"){
   foreach(string key in new[]{"start","stop","panel","status"}){
    using(var i=Mark(key=="start"?Online:key=="stop"?Red:key=="panel"?Blue:Slate,key))
    using(var file=File.Create(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,key+".ico")))i.Save(file);
   } return;
  }
  try{chinese=File.ReadAllText(LanguageFile).Trim()=="zh";}catch(IOException){}catch(UnauthorizedAccessException){}
  try{LoadInstances();}
  catch{MessageBox.Show(L("Check instances.json in the panel folder. Each instance needs a unique ID, root folder and port.","请检查 instances.json，每个实例需要唯一的标识、根目录和端口。"),"Super-agent",MessageBoxButtons.OK,MessageBoxIcon.Warning);return;}
  if(action=="preview" && args.Length==2){
    Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
    var ui=new App("preview");ui.win.ShowInTaskbar=false;ui.win.Opacity=0;ui.win.Show();ui.win.PerformLayout();ui.win.Update();
    using(var b=new Bitmap(ui.win.Width,ui.win.Height)){ui.win.DrawToBitmap(b, new Rectangle(0,0,b.Width,b.Height));b.Save(args[1],System.Drawing.Imaging.ImageFormat.Png);}
    ui.win.Dispose();ui.tray.Dispose();return;
  }
  if(Array.IndexOf(Actions, action)<0)return;
  if(instances.Length>1 && action!="tray")action="status";
  bool first;
  using(var mutex=new Mutex(true,Id+"UI",out first)){
   if(!first){
    for(int n=0;n<20;n++)try{using(var s=EventWaitHandle.OpenExisting(Id+action))s.Set();return;}catch(WaitHandleCannotBeOpenedException){Thread.Sleep(100);}
    return;
   }
   Application.EnableVisualStyles();
   Application.SetCompatibleTextRenderingDefault(false);
   Application.Run(new App(action));
  }
 }
 Dictionary<string,EventWaitHandle> events=new Dictionary<string,EventWaitHandle>();
 Dictionary<Color,Icon> icons=new Dictionary<Color,Icon>();
 NotifyIcon tray=new NotifyIcon();
 System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
 Form win=new Form();
 Label title, hostPid, caption, badge, account, orchestrator, worker, runtime, subagent, subagentLabel;
 readonly ToolTip roleHint=new ToolTip();
 const int LeftKey=24, LeftValue=94, RightKey=218, RightValue=310;
 static readonly string[] Metrics={"running","open","threads","waiting","ended"};
 Label[] values=new Label[Metrics.Length];
 bool desktop;
 float scale=1f;
 Button start, stop, pause, panel;
 ToolStripMenuItem startItem, stopItem, pauseItem, panelItem;
 bool live, valid, draining, held, quitting, starting, uncertain;
 int pid;
 long generation,startedLocal,stopSent,webSent;
 bool webEnabled;
 string phase="",last="";
 Label endpoint;
 void SelectInstance(Instance item){
   current=item;
   generation=startedLocal=stopSent=webSent=0;
   phase=last="";pid=0;live=valid=draining=held=starting=uncertain=desktop=webEnabled=false;
   endpoint.Text="127.0.0.1:"+current.port;

   Refresh();
 }
 static Dictionary<string,object> Read(string path){return Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path));}
 static string Get(Dictionary<string,object> d,string k){return d!=null&&d.ContainsKey(k)?Convert.ToString(d[k]):"";}
 static long Num(Dictionary<string,object> d,string k){long n;long.TryParse(Get(d,k),out n);return n;}
 int U(int a){return (int)Math.Round(a*scale);}
 Font FontAt(float size,bool bold){return new Font("Segoe UI",size*scale,bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel);}
 Label TextAt(string text,int x,int y,int w,int h,float size,bool bold=false,bool muted=false){
   var label=new Label{AutoSize=false,Text=text,Left=U(x),Top=U(y),Width=U(w),Height=U(h),Font=FontAt(size,bold),TextAlign=ContentAlignment.MiddleLeft,AutoEllipsis=true,UseMnemonic=false};
   if(muted)subdued.Add(label);
   win.Controls.Add(label);return label;
 }
 void Rule(int x,int y,int w,int h){dividers.Add(TextAt("",x,y,w,h,10));}
 Button ButtonAt(string name,int x,int width,Action act){
   var b=new Button{Text=name,Left=U(x),Width=U(width),Height=U(38),FlatStyle=FlatStyle.Flat,UseVisualStyleBackColor=false,Cursor=Cursors.Hand,Font=FontAt(14,false)};
   b.FlatAppearance.BorderSize=1;
   b.EnabledChanged+=(s,e)=>PaintButton(b);
   b.Click+=(s,e)=>act();win.Controls.Add(b);return b;
 }
 // An unknown heartbeat is never permission to start a second host.
 void ActionLayout(){
   bool single=instances.Length==1;
   bool showPause=valid && phase!="disabled";
   bool showWeb=valid && !draining && webEnabled;
   bool showStop=valid && !draining;
   bool showStart=!valid && (start.Enabled || starting);
   bool retry=!valid && !starting && !start.Enabled;
   win.SuspendLayout();
   foreach(var c in onlineFields)c.Visible=valid;
   start.Visible=showStart;pause.Visible=showPause;panel.Visible=showWeb;stop.Visible=showStop;
   recheck.Visible=retry;
   startItem.Visible=single && showStart;pauseItem.Visible=single && showPause;
   panelItem.Visible=single && showWeb;stopItem.Visible=single && showStop;
   commandsEnd.Visible=single && (showStart||showPause||showWeb||showStop);
   start.Text=startItem.Text=starting?L("Starting…","正在启动…"):L("Start service","启动服务");
   pause.Text=pauseItem.Text=draining?L("Cancel shutdown and resume intake","取消停机并恢复接单"):held?L("Resume intake","恢复接单"):L("Pause intake","暂停接单");
   pause.Width=U(draining?285:144);
   panel.Left=U(showPause?181:24);
   subagent.Visible=subagentLabel.Visible=valid && subagent.Text.Length>0;
   int row=valid?343:173;
   runtime.Top=U(valid?263:123);
   runtime.Width=U(valid?RightKey-LeftValue-8:482-LeftValue);
   runtimeLabel.Top=runtime.Top;
   foreach(var b in actionButtons)b.Top=U(row);
   int height=U(row+60);
   if(win.ClientSize.Height!=height){
     win.ClientSize=new Size(U(506),height);
     if(win.Visible){
       var area=Screen.FromControl(win).WorkingArea;
       if(win.Bottom>area.Bottom)win.Top=Math.Max(area.Top,area.Bottom-win.Height);
     }
   }
   win.ResumeLayout();
 }
 Button recheck;
 Button[] actionButtons;
 Label runtimeLabel;
 App(string initial){
  preview=initial=="preview";
  if(!preview)foreach(var a in Actions)events[a]=new EventWaitHandle(false,EventResetMode.AutoReset,Id+a);
  foreach(var c in new[]{Slate,Online,Red,Amber,Blue})icons[c]=Mark(c,"status");
  using(var screen=Graphics.FromHwnd(IntPtr.Zero))scale=screen.DpiX/96f;
  var area=Screen.PrimaryScreen.WorkingArea;
  scale=Math.Min(scale,Math.Min((area.Width-24)/506f,(area.Height-90)/403f));
  scale=Math.Max(.85f,scale);
  win.AutoScaleMode=AutoScaleMode.None;win.Text="Super-agent";win.ClientSize=new Size(U(506),U(233));
  win.StartPosition=FormStartPosition.CenterScreen;win.FormBorderStyle=FormBorderStyle.FixedSingle;
  win.MaximizeBox=false;win.Icon=icons[Blue];
  win.HandleCreated+=(s,e)=>TitleBar();
  win.FormClosing+=(s,e)=>{if(!quitting&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;win.Hide();}};
  instanceName=TextAt(instances[0].name,22,12,195,33,18,true);
  instanceName.Visible=instances.Length==1;
  selector=new ComboBox{DropDownStyle=ComboBoxStyle.DropDownList,Left=U(24),Top=U(15),
    FlatStyle=FlatStyle.Flat,Width=U(186),DropDownWidth=U(330),Font=FontAt(15,true),Visible=instances.Length>1};
  selector.AccessibleName="Select instance";
  selector.Items.AddRange(instances);
  selector.SelectedIndex=0;
  win.Controls.Add(selector);
  endpoint=TextAt("",218,13,150,32,13,false,true);
  endpoint.TextAlign=ContentAlignment.MiddleRight;
  badge=TextAt("",371,13,111,32,13);
  badge.TextAlign=ContentAlignment.MiddleRight;
  Rule(24,55,458,1);
  title=TextAt("",22,66,460,32,21,true);
  caption=TextAt("",24,98,458,23,13,false,true);
  runtimeLabel=TextAt("Runtime",LeftKey,123,70,26,13,false,true);
  runtime=TextAt("",LeftValue,123,142,26,14);
  int firstField=win.Controls.Count;
  string[] names={"Running","Open tickets","Pending threads","Replies due","Completed"};
  int[] edges={24,101,194,307,392,482};
  for(int i=0;i<names.Length;i++){
    int x=edges[i],w=edges[i+1]-x;

    var name=TextAt(names[i],x,139,w,28,13,false,true);
    values[i]=TextAt("—",x,167,w,38,20,true);
    name.TextAlign=ContentAlignment.BottomCenter;values[i].TextAlign=ContentAlignment.MiddleCenter;
    cells.Add(name);cells.Add(values[i]);
  }
  TextAt("Account",LeftKey,228,70,26,13,false,true);
  account=TextAt("",LeftValue,228,RightKey-LeftValue-8,26,14);
  TextAt("Host PID",LeftKey,298,70,26,13,false,true);
  hostPid=TextAt("",LeftValue,298,RightKey-LeftValue-8,26,14);
  TextAt("Orchestrator",RightKey,228,90,26,13,false,true);
  orchestrator=TextAt("",RightValue,228,482-RightValue,26,14);
  TextAt("Worker",RightKey,263,90,26,13,false,true);
  worker=TextAt("",RightValue,263,482-RightValue,26,14);
  subagentLabel=TextAt("Subagent",RightKey,298,90,26,13,false,true);
  subagent=TextAt("",RightValue,298,482-RightValue,26,14);
  for(int i=firstField;i<win.Controls.Count;i++)onlineFields.Add(win.Controls[i]);
  start=ButtonAt("Start service",24,144,()=>Do("start"));
  pause=ButtonAt("Pause intake",24,144,()=>Do(held?"resume":"pause"));
  panel=ButtonAt("Open dashboard",181,144,()=>Do("panel"));
  stop=ButtonAt("Shut down safely",338,144,()=>Do("stop"));
  recheck=ButtonAt("Check again",24,144,()=>Refresh());
  actionButtons=new[]{start,pause,panel,stop,recheck};
  menu=new ContextMenuStrip();
  menu.Items.Add("Show panel",null,(s,e)=>Show());
  commandsEnd=new ToolStripSeparator();
  menu.Items.Add(commandsEnd);
  startItem=(ToolStripMenuItem)menu.Items.Add("Start service",null,(s,e)=>Do("start"));
  pauseItem=(ToolStripMenuItem)menu.Items.Add("Pause intake",null,(s,e)=>Do(held?"resume":"pause"));
  panelItem=(ToolStripMenuItem)menu.Items.Add("Open dashboard",null,(s,e)=>Do("panel"));
  stopItem=(ToolStripMenuItem)menu.Items.Add("Shut down safely",null,(s,e)=>Do("stop"));
  menu.Items.Add(new ToolStripSeparator());
  language=(ToolStripMenuItem)menu.Items.Add("Language");
  AddLanguage("English",false);AddLanguage("简体中文",true);
  appearance=(ToolStripMenuItem)menu.Items.Add("Appearance");
  AddAppearance("Use system setting","system");AddAppearance("Light","light");AddAppearance("Dark","dark");
  menu.Items.Add("Exit panel (keep service running)",null,(s,e)=>{quitting=true;tray.Visible=false;win.Close();ExitThread();});
  try{
    var saved=File.ReadAllText(ThemeFile).Trim();
    if(saved=="light"||saved=="dark")preference=saved;
  }catch(IOException){}catch(UnauthorizedAccessException){}
  foreach(Control c in win.Controls)if(c!=instanceName && c!=selector)BindLabel(c.Text,value=>c.Text=value);
  foreach(ToolStripItem item in menu.Items)BindLabel(item.Text,value=>item.Text=value);
  foreach(ToolStripItem item in appearance.DropDownItems)BindLabel(item.Text,value=>item.Text=value);
  SetLanguage(chinese);
  SetAppearance(preference);
  selector.SelectedIndexChanged+=(s,e)=>SelectInstance((Instance)selector.SelectedItem);
  SelectInstance(instances[0]);
  tray.ContextMenuStrip=menu;
  tray.MouseClick+=(s,e)=>{if(e.Button==MouseButtons.Left)Show();};
  if(preview)return;
  win.Activated+=(s,e)=>ApplyTheme();
  menu.Opening+=(s,e)=>{ApplyTheme();Refresh();};
  tray.Visible=true;
  timer.Interval=800;timer.Tick+=(s,e)=>{
    if(win.Visible && preference=="system" && Now>=nextThemeCheck){ApplyTheme();nextThemeCheck=Now+3200;}
    Refresh();foreach(var pair in events)if(pair.Value.WaitOne(0))Do(instances.Length>1?"status":pair.Key);
  };
  timer.Start();Do(initial);
 }

 void Show(){win.Show();win.WindowState=FormWindowState.Normal;win.Activate();}
 void Tip(string msg){tray.ShowBalloonTip(4500,current.name,msg,ToolTipIcon.Info);}
 void Refresh(){
  try{
    var report=Root+@"\review\host-status.json";
    var r=File.Exists(report)?Read(report):null;
    if(r==null && (File.Exists(report) || current.legacy || !Directory.Exists(Control) || File.Exists(Control+"status.json") ||
       !File.Exists(Path.Combine(Root,"host-pins.json"))))throw new IOException();
    if(r!=null&&!current.legacy&&(Get(r,"instance")!=current.id||Num(r,"port")!=current.port))throw new InvalidDataException();
    pid=(int)Num(r,"hostPid");live=false;uncertain=false;
    desktop=false;
    long processTime=0;
    if(pid>0 && Get(r,"phase")=="running")try{using(var p=Process.GetProcessById(pid)){
      string exe=p.MainModule.FileName;
      desktop=String.Equals(exe,Path.Combine(current.desktopRoot,"DeepSeek Harness.exe"),StringComparison.OrdinalIgnoreCase);
      live=desktop || (p.ProcessName=="node" && String.Equals(exe,current.node,StringComparison.OrdinalIgnoreCase));
      processTime=new DateTimeOffset(p.StartTime).ToUnixTimeMilliseconds();
    }}catch(ArgumentException){}
    var status=File.Exists(Control+"status.json")?Read(Control+"status.json"):null;
    generation=Num(status,"started");
    bool identity=current.legacy ? Get(status,"instance")=="" :
      Get(status,"instance")==current.id && Num(status,"port")==current.port;
    valid=live && identity && generation>=processTime && generation<=Num(status,"at") && Num(status,"pid")==pid && Now-Num(status,"at")<12500 && Now>=Num(status,"at");
    if(valid)startedLocal=0;
    starting=!valid && ((startedLocal>0 && Now-startedLocal<120000) || (live && Get(r,"phase")=="running" && DateTime.TryParse(Get(r,"startedUtc"),out bootTime) && (DateTime.Now-bootTime).TotalSeconds<120));
    var reported=Get(r,"phase");
    if(!current.legacy && (reported=="failed-preflight" || reported=="failed-exit"))starting=false;
    uncertain=!valid && !starting && (live || (r!=null && reported!="exited"));
    phase=valid?Get(status,"phase"):starting?"opening":uncertain?"fault":"off";
    draining=phase=="draining";held=phase=="hold"||draining;
    RenderStatus(status,reported);
   }catch{
    valid=false;live=true;uncertain=true;starting=false;title.Text=L("Status unavailable","状态暂不可用");
    foreach(var value in values)value.Text="—";
    account.Text=orchestrator.Text=worker.Text=runtime.Text=hostPid.Text="—";
    subagent.Text="";
    caption.Text=L("Check the control folder, launch manifest and host status.","请检查所选实例的控制目录、启动清单和宿主状态。");
    badge.Text=L("●  Unknown","●  状态未知");PaintBadge();tray.Text=TrayLabel(L("Unknown","状态未知"));
    start.Enabled=stop.Enabled=pause.Enabled=panel.Enabled=false;
    startItem.Enabled=stopItem.Enabled=pauseItem.Enabled=panelItem.Enabled=false;
    title.ForeColor=Warning;tray.Icon=icons[Red];ActionLayout();
   }
 }
 string TrayLabel(string state){
   string name=current.name.Length>38?current.name.Substring(0,37)+"…":current.name;
   return name+" · "+state;
 }
 static string DshRole(string value){
   var id=value.Trim();
   return id==""?"DSH":"DSH · "+(id=="deepseek-flash"?"DeepSeek Flash":id);
 }
 static string SubagentNames(Dictionary<string,object> status){
   object value;
   if(status==null || !status.TryGetValue("activeDshSubagents",out value))return "";
   var models=value as System.Collections.IList;
   if(models==null)return "";
   var counts=new Dictionary<string,int>();
   foreach(var entry in models){
     if(!(entry is string))continue;
     var name=DshRole((string)entry);
     int count;counts.TryGetValue(name,out count);counts[name]=count+1;
   }
   var names=new List<string>();
   foreach(var pair in counts)names.Add(pair.Key+(pair.Value>1?" × "+pair.Value:""));
   names.Sort(StringComparer.Ordinal);
   return String.Join(", ",names);
 }
 void RoleText(Label label,string text){
   if(label.Text==text)return;
   label.Text=text;
   roleHint.SetToolTip(label,text=="DSH"?L("Model not reported","未上报模型"):text);
 }
 void RenderStatus(Dictionary<string,object> status,string reported){
    var color=phase=="ready"?Online:phase=="off"?Slate:phase=="error"||phase=="fault"?Red:Amber;
    string label=phase=="ready"?L("Accepting tasks","正在接单"):phase=="opening"?L("Starting service","正在启动"):phase=="starting"?L("Waiting for GitHub","等待 GitHub 轮询"):phase=="off"?L("Service stopped","服务已停止"):phase=="draining"?L("Shutting down","等待任务完成"):phase=="hold"?L("Intake paused","已暂停接单"):phase=="disabled"?L("Intake disabled","接单已停用"):phase=="error"?L("Service issue","组件需要检查"):L("Check startup","需要检查启动状态");
    tray.Icon=icons[color];tray.Text=TrayLabel(label);title.ForeColor=uncertain?Warning:Ink;
    badge.Text=valid?L("●  Online","●  服务在线"):starting?L("●  Starting","●  启动中"):uncertain?L("●  Check status","●  状态异常"):L("●  Offline","●  离线");
    PaintBadge();
    if(title.Text!=label)title.Text=label;
    for(int i=0;i<Metrics.Length;i++)
      values[i].Text=valid && status.ContainsKey(Metrics[i])?Num(status,Metrics[i]).ToString():"—";
    account.Text=valid?Get(status,"agent"):"—";
    // Old supervisors only publish the Worker model. Never copy it to the other role.
    RoleText(orchestrator,valid?DshRole(Get(status,"orchestratorModel")):"—");
    RoleText(worker,valid?DshRole(Get(status,"model")):"—");
    RoleText(subagent,valid?SubagentNames(status):"");
    runtime.Text=valid?(desktop?L("DSH Desktop CLI","DSH 桌面版 CLI"):L("DSH CLI","DSH 独立 CLI")):L("Windows  ·  Manual start","Windows · 手动启动");
    hostPid.Text=valid?pid.ToString():"—";
    caption.Text=draining&&Get(status,"effects")=="True"?L("Waiting for background operations to finish before shutdown.","正在等待后台操作完成，服务将自动停止。"):
      draining?L("The service will stop once tasks and replies are complete.","工单和回执处理完毕后，服务将自动停止。"):
      valid&&Get(status,"review")=="True"?L("Shutdown blocked. Check open tickets and replies in the dashboard.","停机受阻，请在管理页检查未完成工单和待发回执。"):
      uncertain?L("Check host-status.json in the instance’s review folder.","请检查实例 review 目录内的 host-status.json。"):
      phase=="off"?L("Start the service, then resume intake when ready.","启动后保持暂停，确认服务正常后可恢复接单。"):
      starting?L("Waiting for the service to become ready.","正在等待服务就绪，请稍候。"):
      held?L("Existing tasks and replies continue. New tasks are on hold.","暂停接收新指令，已接工单仍可执行和回帖。"):
      phase=="ready"?L("Listening for requests from authorized senders.","按当前实例的来源、触发规则和发令名单接单。"):
      phase=="disabled"?L("Check intake settings in the dashboard.","请在管理页检查接单设置。"):
      phase=="error"?L("Open the dashboard to check the affected component.","请在管理页查看异常组件。"):L("Waiting for the host and GitHub connection.","请等待宿主和 GitHub 连接就绪。");
    if(!current.legacy && reported=="failed-preflight")
      caption.Text=L("Check the launch manifest, file versions and instance folders.","启动前检查未通过，请核对实例清单、文件版本和目录。");
    start.Enabled=startItem.Enabled=!live&&!starting&&(!uncertain||reported=="failed-preflight");
    webEnabled=valid&&desktop&&Get(status,"webState")!="";
    if(webSent>0 && (!valid || generation>webSent))webSent=0;
    if(webSent>0){
      var state=Num(status,"webAt")==webSent?Get(status,"webState"):"";
      if(state=="sent"){webSent=0;Tip(L("Dashboard request sent to your default browser.","已交给默认浏览器，请在浏览器中查看管理页。"));}
      else if(state=="failed"||Now-webSent>23000){webSent=0;Tip(L("Could not open the dashboard. Check your browser and host status.","管理页未能打开，请检查默认浏览器和宿主状态。"));}
      else caption.Text=L("Opening the dashboard through local DSH sign-in…","正在通过本机 DSH 登录入口打开管理页…");
    }
    panel.Enabled=panelItem.Enabled=webEnabled&&!draining&&webSent==0;
    stop.Enabled=stopItem.Enabled=valid&&!draining;
    pause.Enabled=pauseItem.Enabled=valid&&phase!="disabled";
    ActionLayout();
    if(stopSent>0&&!live&&!starting&&phase=="off"){Tip(L("The service has stopped.","宿主已退出。"));stopSent=0;}
    if(!preview&&last!=phase&&last!=""&&(phase=="fault"||phase=="error"||phase=="ready"))Tip(label);
    last=phase;
 }
 DateTime bootTime;
 void Do(string action){
  try{
   var seenPid=pid;
   var seenGeneration=generation;
   Refresh();
   if(action=="tray")return;
   if(action=="status"){Show();return;}
   if(action=="start"){
     if(!start.Enabled){Show();return;}
     string script=current.legacy?Path.Combine(Root,"Flinro-Host.ps1"):Path.Combine(Home,"SuperAgent-Host.ps1");
     if(!File.Exists(current.pwsh)||!File.Exists(script))throw new IOException();
     var args="-NoProfile -NonInteractive -File \""+script+"\"";
     if(!current.legacy)args+=" -InstanceId "+current.id+" -RegistryHash "+registryHash;
     var info=new ProcessStartInfo(current.pwsh,args){UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden,WorkingDirectory=current.legacy?Path.Combine(Root,"home"):Root};
     using(var started=Process.Start(info)){} startedLocal=Now;Refresh();Show();return;
   }
   if(valid && (pid!=seenPid || generation!=seenGeneration)){Show();Tip(L("The host changed. Check the current status and try again.","宿主已切换，请确认状态后重试。"));return;}
   if(!valid){Show();Tip(live?L("No current heartbeat. The host was left running.","尚未收到有效心跳，宿主状态未知。"):L("The service is not running.","服务未启动。"));return;}
   if(action=="panel"){
     if(draining||!webEnabled){Show();Tip(L("The host is not ready to open the dashboard.","当前宿主尚未就绪，暂时无法打开管理页。"));return;}
     string target=Control+"web-request.json";
     string part=Control+"web-"+Guid.NewGuid().ToString("N")+".tmp";
     long when=Now;
     File.WriteAllText(part,Json.Serialize(new {instance=current.id,action="panel",pid=pid,started=generation,at=when}),new UTF8Encoding(false));
     if(File.Exists(target))File.Replace(part,target,null);else File.Move(part,target);
     webSent=when;Refresh();return;
   }
   if(action=="stop"||action=="pause"||action=="resume"){
     if((action=="resume" && !held)||(action=="pause" && (held||phase=="disabled"))){Show();return;}
     if(draining&&action!="resume"){Show();return;}
     string temp=Control+"request."+Guid.NewGuid().ToString("N")+".tmp";
     File.WriteAllText(temp,Json.Serialize(new {instance=current.id,action=action,pid=pid,started=generation,at=Now}),new UTF8Encoding(false));
     string req=Control+"request.json";
     if(File.Exists(req))File.Replace(temp,req,null);else File.Move(temp,req);
     if(action=="stop")stopSent=Now;else if(action=="resume")stopSent=0;
     Show();caption.Text=L("Request sent. Waiting for the host to confirm.","操作已提交，正在等待宿主确认。");
   }
  }catch{Show();Tip(L("Action failed. Check startup requirements and control files.","操作没有完成，请检查启动条件和管理文件。"));}
 }
 protected override void ExitThreadCore(){timer.Stop();roleHint.Dispose();tray.Visible=false;tray.Dispose();foreach(var ev in events.Values)ev.Dispose();foreach(var icon in icons.Values)icon.Dispose();base.ExitThreadCore();}
}
